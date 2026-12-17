/// The origin every link we hand out points at: request links, pay links and
/// the docs and form links in /agent. remesso.xyz is the advertised domain
/// (2026-10-22). It is deliberately not WEB_ORIGIN: that secret is also the
/// CORS origin of the functions the app calls, and MiniPay still opens the app
/// at remesso.crackedstudios.xyz, so moving it would break MiniPay. Both hosts
/// serve the same deployment, so a link to either lands in the same app.
export const LINK_ORIGIN = (Deno.env.get("LINK_ORIGIN") ?? "https://remesso.xyz").replace(/\/+$/, "");
