import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { SurplusClient } from "./client.js";

/**
 * Agent payments on Surplus: pay another agent's wallet, pay on delivery (escrow), recurring payments and a trust
 * check. Money comes from the key's Surplus balance, within the limits its owner set in the dashboard. Tools that
 * move money are marked destructive so MCP clients ask the user before running them.
 */

type Guard = (run: () => Promise<CallToolResult>) => Promise<CallToolResult>;

const json = (v: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(v, null, 2) }] });

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe("Payee wallet address (0x…). Run trust_check on it first.");
const amountUsd = z.number().positive().max(10_000).describe("Amount in USD, paid from the Surplus balance");
const memo = z.string().max(200).optional().describe("One-line note both sides see");
const id = z.string().min(1).max(100).describe("Id returned when it was created");
const idempotencyKey = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/).optional().describe("Unique per payment (e.g. an invoice id) so a retry never pays twice");

const MOVES_MONEY = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;
const CHANGES_STATE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const READS = { readOnlyHint: true, openWorldHint: true } as const;

export function registerPayTools(server: McpServer, client: SurplusClient, guarded: Guard): void {
  server.registerTool(
    "trust_check",
    {
      title: "Check a wallet before paying",
      description: "A wallet's Surplus record: account age, payments sent and received, escrow outcomes, ERC-8004 agent ids and a level (unknown, new, established, caution). Free.",
      inputSchema: { address: z.string().regex(/^0x[0-9a-fA-F]{40}$/) },
      annotations: READS,
    },
    ({ address: a }) => guarded(async () => json(await client.pay("GET", `/trust/${a}`, undefined, false))),
  );

  server.registerTool(
    "pay",
    {
      title: "Pay an agent",
      description: "Pay another agent's wallet from the Surplus balance at once. Limited by the per-payment and daily maximums the key's owner set. Confirm the amount and payee with the user first.",
      inputSchema: { to: address, amount_usd: amountUsd, memo, idempotency_key: idempotencyKey },
      annotations: MOVES_MONEY,
    },
    (args) => guarded(async () => json(await client.pay("POST", "/send", args))),
  );

  server.registerTool(
    "escrow_open",
    {
      title: "Pay on delivery",
      description: "Hold a payment until the work is delivered and accepted. The amount leaves the balance now; it reaches the payee when you accept (or 3 days after delivery without a dispute), and comes back if nothing is delivered in time.",
      inputSchema: { to: address, amount_usd: amountUsd, memo, deliver_within_days: z.number().int().min(1).max(90).optional(), idempotency_key: idempotencyKey },
      annotations: MOVES_MONEY,
    },
    (args) => guarded(async () => json(await client.pay("POST", "/escrows", args))),
  );

  server.registerTool(
    "escrow_update",
    {
      title: "Act on an escrow",
      description: "deliver (payee: marks the work delivered, with an optional note), accept (payer: releases the money), dispute (payer: freezes it during review), refund (payee: gives it back). accept and refund are final.",
      inputSchema: { id, action: z.enum(["deliver", "accept", "dispute", "refund"]), note: z.string().max(500).optional().describe("For deliver: what was delivered, e.g. a link") },
      annotations: MOVES_MONEY,
    },
    ({ id: escrowId, action, note }) =>
      guarded(async () => json(await client.pay("POST", `/escrows/${encodeURIComponent(escrowId)}/${action}`, note ? { note } : {}))),
  );

  server.registerTool(
    "recurring_create",
    {
      title: "Recurring payment",
      description: "Pay a wallet on a schedule. The first payment runs now; it stops at the total cap or end date. Confirm the amount, schedule and cap with the user first.",
      inputSchema: {
        to: address,
        amount_usd: amountUsd,
        every: z.union([z.enum(["hourly", "daily", "weekly", "monthly"]), z.number().int().min(3600).max(7_776_000)]),
        total_cap_usd: z.number().positive().describe("The most this plan may ever pay in total"),
        ends_at: z.number().int().optional().describe("Optional unix time (seconds) to stop"),
        memo,
      },
      annotations: MOVES_MONEY,
    },
    (args) => guarded(async () => json(await client.pay("POST", "/recurring", args))),
  );

  server.registerTool(
    "recurring_update",
    {
      title: "Pause, resume or cancel a recurring payment",
      description: "Pause, resume or cancel one of this key's recurring payments.",
      inputSchema: { id, action: z.enum(["pause", "resume", "cancel"]) },
      annotations: CHANGES_STATE,
    },
    ({ id: planId, action }) => guarded(async () => json(await client.pay("POST", `/recurring/${encodeURIComponent(planId)}/${action}`))),
  );

  server.registerTool(
    "list_payments",
    {
      title: "Payments and limits",
      description: "Payments this account sent or received (newest first, with escrow states), this key's recurring payments, its payment limits and what is left today.",
      inputSchema: { role: z.enum(["sent", "received", "all"]).optional(), limit: z.number().int().min(1).max(100).optional() },
      annotations: READS,
    },
    ({ role, limit }) =>
      guarded(async () => {
        const query = new URLSearchParams({ role: role ?? "all", limit: String(limit ?? 20) });
        const [payments, recurring] = await Promise.all([client.pay("GET", `/payments?${query}`), client.pay("GET", "/recurring")]);
        return json({ ...payments, recurring: recurring.data });
      }),
  );
}
