import { Nuvion, type CounterpartyCreateParams, type PaymentDetailCreateParams, type TransferCreateParams } from "@umohpyro/nuvion";
import { NextResponse } from "next/server";
import { limited } from "@/lib/ratelimit";

type Step = { name: string; method: string; path: string; reused?: boolean; status?: number; request?: unknown; response?: unknown };

export async function POST(req: Request) {
  // Vercel sets x-forwarded-for; the first entry is the client.
  const wait = limited(req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "local");
  if (wait) {
    return NextResponse.json({ ok: false, error: `Too many requests. Try again in ${wait} seconds.`, steps: [] }, { status: 429, headers: { "Retry-After": String(wait) } });
  }
  const f = await req.json();
  const { apiKey, entityId, accountId, currency, recipient } = f;
  const amount = Number(f.amount);
  if (!apiKey || !accountId || !recipient?.ban || !currency || !Number.isInteger(amount) || amount < 1) {
    return NextResponse.json({ ok: false, error: "Missing API key, account ID, recipient account number or currency, or the amount is not a whole number of at least 1 minor unit.", steps: [] }, { status: 400 });
  }

  const steps: Step[] = [];
  // Each step keeps what was sent and Nuvion's full answer, for the page to show. The key is never part of either.
  function begin<T>(name: string, path: string, body: T): T {
    steps.push({ name, method: "POST", path, request: body });
    return body;
  }
  const record: typeof fetch = async (url, init) => {
    const res = await fetch(url, init);
    const step = steps[steps.length - 1];
    step.status = res.status;
    step.response = await res.clone().json().catch(() => ({}));
    return res;
  };
  // `entity_id` goes on every call when acting for a child entity, and is left out otherwise.
  const ent = entityId ? { entity_id: entityId } : {};

  try {
    const nuvion = new Nuvion({ apiKey, environment: "sandbox", fetch: record });

    // Step 1: the recipient as a counterparty. Once per recipient, so the client passes the ID back to reuse it.
    let counterpartyId: string = f.counterpartyId;
    if (counterpartyId) steps.push({ name: "Create counterparty", method: "POST", path: "/counterparties", reused: true });
    else {
      const cp = await nuvion.counterparties.create(begin<CounterpartyCreateParams>("Create counterparty", "/counterparties", {
        type: "business",
        ...ent,
        nickname: recipient.name,
        profile: {
          legal_name: recipient.name,
          relationship: "supplier",
          email: "accounts@mercato.example",
          registered_address: { line1: "12 Market Street", city: "London", postal_code: "EC1A 1BB", country: "GB" },
        },
      }));
      counterpartyId = cp.id;
    }

    // Step 2: a book-transfer payment detail whose account_number is the recipient's nuvion_ban.
    let paymentDetailId: string = f.paymentDetailId;
    if (paymentDetailId) steps.push({ name: "Add payment detail", method: "POST", path: "/payment-details", reused: true });
    else {
      const pd = await nuvion.paymentDetails.create(begin<PaymentDetailCreateParams>("Add payment detail", "/payment-details", {
        payment_method: "book-transfer",
        currency,
        account_holder_name: recipient.name,
        ...ent,
        counterparty_id: counterpartyId,
        account_number: recipient.ban,
      }));
      paymentDetailId = pd.id;
    }

    // Step 3: the transfer. `send` retries a lost answer with the same unique_reference, so it cannot pay twice.
    const transfer = await nuvion.transfers.send(begin<TransferCreateParams>("Send transfer", "/transfers", {
      ...ent,
      account_id: accountId,
      counterparty_id: counterpartyId,
      payment_detail_id: paymentDetailId,
      amount,
      currency,
      narration: f.narration || "Transfer",
      payment_type: "book-transfer",
      unique_reference: `${f.reference || "PAY"}-${Date.now()}`,
    }));
    return NextResponse.json({ ok: true, steps, counterpartyId, paymentDetailId, transfer });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e.message ?? String(e), steps }, { status: e.status ?? 502 });
  }
}
