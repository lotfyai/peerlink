// This version, and the one line that installs or updates peerlink. Nothing else here: every module can import it.

/** This version. (docs/RELEASING.md lists every place that carries it.) */
export const VERSION = "0.3.5";

/** The npm tag of a version's kind: a test version (with a dash, 0.3.0-rc.1) is under "next", a release under "latest". */
export const npmTag = (version: string = VERSION): string => (version.includes("-") ? "next" : "latest");

/**
 * The one line that installs or updates peerlink, in every text that tells a person how. With a tag, npx always asks npm
 * for the newest version of it (without one, npx can start an older copy that it keeps).
 */
export const setupLine = (version: string = VERSION): string => `npx -y peerlink-cli@${npmTag(version)} setup`;

/**
 * peerlink's website, as a package: npm, pnpm, yarn and bun get the newest release there, a browser gets the page.
 * npm's account waits for a hold to end, so npm has no 0.3 yet, and its newest (0.2.6) cannot accept a 0.3 invite: every
 * line that sets up or repairs peerlink takes it from there. (Always with https://: without it, npm reads a package name.)
 * The address has no version: npx keeps a copy for each address, so this line installs and repairs, and an update comes
 * from npm again (the update notice names npm's line).
 */
export const PACKAGE_URL = "https://peerlink-cli.com";
export const SETUP_LINE = `npx -y ${PACKAGE_URL} setup`;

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
