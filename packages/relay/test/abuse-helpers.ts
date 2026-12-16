export { fromB64, fromUtf8, openSealBox, registerMessage, toB64, type SystemPlain } from "@peerlink/protocol";
export function utcDayForTest(): string {
  return new Date().toISOString().slice(0, 10);
}
