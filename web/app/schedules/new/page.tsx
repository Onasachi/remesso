"use client";

/// The old "new schedule" form. Remesso makes no automated or recurring
/// payments since 2026-12-11 (MiniPay declined the listing over them), so a
/// link here (old pay links, requests, the Claude connector's links) goes to
/// the one-off Pay screen with the same terms; one naming a request goes to
/// that request's page.
import { useRouter } from "next/navigation";
import { useEffect } from "react";

export default function NewScheduleRedirect() {
  const router = useRouter();
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const req = q.get("req");
    if (req) {
      router.replace(`/r/${req}`);
      return;
    }
    q.delete("every");
    q.delete("runs");
    const rest = q.toString();
    router.replace(rest ? `/pay?${rest}` : "/pay");
  }, [router]);
  return <p className="mt-6 text-[14px] text-ink-3">Opening Pay…</p>;
}
