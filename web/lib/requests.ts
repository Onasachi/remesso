/// Requests and invoices: asking to be paid. Through the public
/// `request-payment` function, which writes and reads `payment_requests`;
/// nothing here is signed, so MiniPay can make them too.
import { functionError, supabase } from "./supabase";

export type InvoiceItem = { description: string; quantity: number; amount: string };

export type NewRequest = {
  /// The wallet that is paid: the requester's own.
  to: string;
  /// Who is asked; null for a request shared by link only.
  payer: string | null;
  amount: string;
  token: string;
  from: string | null;
  note: string | null;
  kind: "request" | "invoice";
  invoice?: { number: string | null; payerName: string | null; dueDate: string | null; items: InvoiceItem[] };
};

/// The request's page, which anyone with the link can pay from.
export function requestUrl(id: string): string {
  return `${typeof window === "undefined" ? "" : window.location.origin}/r/${id}`;
}

export async function createRequest(r: NewRequest): Promise<string> {
  const { data, error } = await supabase().functions.invoke("request-payment", {
    body: {
      to: r.to,
      payer: r.payer,
      amount: r.amount,
      token: r.token,
      from: r.from,
      note: r.note,
      kind: r.kind,
      ...(r.kind === "invoice" && r.invoice ? { invoice: r.invoice } : {}),
    },
  });
  if (error) throw new Error(await functionError(error));
  return (data as { id: string }).id;
}

/// The phone's share sheet where there is one (MiniPay has it), the clipboard
/// otherwise.
export async function shareRequest(id: string, invoice: boolean): Promise<void> {
  const url = requestUrl(id);
  const text = invoice ? "Here's my invoice. You can pay it with Remesso:" : "You can pay me with Remesso:";
  if (navigator.share) {
    await navigator.share({ title: invoice ? "Invoice" : "Payment request", text, url });
    return;
  }
  await navigator.clipboard?.writeText(url);
}

export type RequestStatus = {
  id: string;
  reference: string;
  invoiceId: string | null;
  status: "pending" | "accepted" | "accepted_with_changes" | "declined" | "expired" | "dismissed" | "used";
  kind: "request" | "invoice";
  payer: string | null;
  from: string | null;
  note: string | null;
  createdAt: string;
  invoice: { number: string | null; items: InvoiceItem[] | null; dueDate: string | null; payerName: string | null } | null;
  requested: { to: string; amount: string | null; token: string | null; intervalSeconds: number | null; runs: number | null };
  payment: {
    state: "paid" | "scheduled" | "failed";
    txs: { txHash: string; amount: string; final: boolean; blockTime: string }[];
  } | null;
};

export async function requestStatus(id: string): Promise<RequestStatus> {
  const { data, error } = await supabase().functions.invoke("request-payment", { body: { action: "status", id } });
  if (error) throw new Error(await functionError(error));
  return data as RequestStatus;
}

export type MyRequest = {
  id: string;
  kind: "request" | "invoice";
  payer: string | null;
  amount: string | null;
  token: string | null;
  note: string | null;
  status: string;
  answered: boolean;
  invoiceNumber: string | null;
  dueDate: string | null;
  payerName: string | null;
  createdAt: string;
};

/// What a wallet asked for, newest first (180 days).
export async function myRequests(to: string): Promise<MyRequest[]> {
  const { data, error } = await supabase().functions.invoke("request-payment", { body: { action: "list", to } });
  if (error) throw new Error(await functionError(error));
  return (data as { requests: MyRequest[] }).requests;
}
