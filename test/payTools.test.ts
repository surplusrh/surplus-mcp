import { describe, expect, it } from "vitest";
import { connect, jsonResponse, KEY, stubFetch, testConfig, textOf } from "./helpers.js";

const PAYEE = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

describe("payment tools", () => {
  it("pay posts to /pay/send with the key", async () => {
    const stub = stubFetch({ "/pay/send": () => jsonResponse({ id: "p1", status: "paid" }, 201) });
    const client = await connect(testConfig(), stub.fetch);
    const r = await client.callTool({ name: "pay", arguments: { to: PAYEE, amount_usd: 2, idempotency_key: "inv-1" } });
    expect(textOf(r)).toContain('"status": "paid"');
    const call = stub.calls[0]!;
    expect(new Headers(call.init.headers).get("Authorization")).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(String(call.init.body))).toEqual({ to: PAYEE, amount_usd: 2, idempotency_key: "inv-1" });
  });

  it("marks money-moving tools destructive", async () => {
    const client = await connect(testConfig(), stubFetch({}).fetch);
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.pay!.annotations?.destructiveHint).toBe(true);
    expect(byName.trust_check!.annotations?.readOnlyHint).toBe(true);
  });

  it("trust_check works without a key", async () => {
    const stub = stubFetch({ [`/pay/trust/${PAYEE}`]: () => jsonResponse({ level: "new" }) });
    const client = await connect(testConfig({ apiKey: null }), stub.fetch);
    const r = await client.callTool({ name: "trust_check", arguments: { address: PAYEE } });
    expect(textOf(r)).toContain('"level": "new"');
    expect(new Headers(stub.calls[0]!.init.headers).get("Authorization")).toBeNull();
  });

  it("escrow_update calls the action path and reports refusals", async () => {
    const stub = stubFetch({ "/pay/escrows/e1/accept": () => jsonResponse({ error: { message: "This escrow is already released or refunded.", code: "wrong_state" } }, 409) });
    const client = await connect(testConfig(), stub.fetch);
    const r = await client.callTool({ name: "escrow_update", arguments: { id: "e1", action: "accept" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("HTTP 409");
  });
});
