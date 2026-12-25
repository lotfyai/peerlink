// This version, and the one line that installs or updates peerlink. Nothing else here: every module can import it.

/** This version. (docs/RELEASING.md lists every place that carries it.) */
export const VERSION = "0.3.13";

/** The npm tag of a version's kind: a test version (with a dash, 0.3.0-rc.1) is under "next", a release under "latest". */
export const npmTag = (version: string = VERSION): string => (version.includes("-") ? "next" : "latest");

/**
 * peerlink's website, as a package: npm, pnpm, yarn and bun get the newest release there, a browser gets the page.
 * Every line that sets up or repairs peerlink takes it from there (npm's account was on hold from 19 to 22 December 2026,
 * when 0.3 came out; npm has the same releases since then). (Always with https://: without it, npm reads a package name.)
 * The address has no version, and npx keeps ONE copy for each address, for ever: the second time it starts the old copy
 * (the owner's Mac got 0.3.1 again a day after 0.3.4, 2026-12-21). So a copy that npx started from this address asks
 * for the newest version first and hands over to it (one-peerlink.ts), and an update names the address with its version.
 */
export const PACKAGE_URL = "https://peerlink-cli.com";
export const SETUP_LINE = `npx -y ${PACKAGE_URL} setup`;
/** The newest versions, as npm's dist-tags: {"latest": "0.3.6"}. A number only: no command ever comes from there. */
export const NEWEST_URL = `${PACKAGE_URL}/latest.json`;

/** Exactly one version, as npx takes it: 0.3 and newer from the website (every version has its own address), older ones from npm. */
export const packageOf = (version: string = VERSION): string => (compareVersions(version.split("-")[0]!, "0.3.0") < 0 ? `peerlink-cli@${version}` : `${PACKAGE_URL}/dl/peerlink-cli-${version}.tgz`);
/** The one line that installs exactly this version. */
export const setupLine = (version: string = VERSION): string => `npx -y ${packageOf(version)} setup`;

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Is release `a` older than `b`? A test version (0.3.0-rc.1) is older than its release (0.3.0). */
export function olderRelease(a: string, b: string): boolean {
  const [va = "", ta] = a.split(/-(.*)/);
  const [vb = "", tb] = b.split(/-(.*)/);
  const d = compareVersions(va, vb);
  if (d) return d < 0;
  if (ta === undefined || tb === undefined) return ta !== undefined && tb === undefined;
  return ta.localeCompare(tb, "en", { numeric: true }) < 0;
}
