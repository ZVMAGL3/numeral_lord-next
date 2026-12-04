export function resolveRelayEndpoint(): string {
  // A query override lets the static preview target a separate relay.
  const configured = new URLSearchParams(window.location.search).get("relay");
  if (configured) return configured;
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  if (import.meta.env.DEV || window.location.port === "5173") {
    const hostname = window.location.hostname;
    const relayHost = ["localhost", "127.0.0.1", "[::1]"].includes(hostname) ? "127.0.0.1" : hostname;
    return `${protocol}://${relayHost}:2567`;
  }
  if (window.location.pathname.startsWith("/numeral-lord-play-stage/")) {
    return `${protocol}://${window.location.host}/numeral-lord-stage`;
  }
  return `${protocol}://${window.location.host}/numeral-lord`;
}
