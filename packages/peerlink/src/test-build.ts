// Switches for the tests work only in the build that the tests make (tsup.config.ts sets __PEERLINK_TEST_BUILD__ from
// PEERLINK_TEST_BUILD=1; test/fixtures/global-setup.ts). In every other build, so in every published one, this is
// false: then no environment variable (also not together with the test runner's name) opens a test switch that gives
// access, stands in for a terminal, or hides the agent around a shell. (Source that a test runner loads has no such
// constant: there the test runner's own variable decides, as before.)
declare const __PEERLINK_TEST_BUILD__: boolean | undefined;
export const TEST_BUILD: boolean = typeof __PEERLINK_TEST_BUILD__ === "undefined" ? Boolean(process.env.VITEST) : __PEERLINK_TEST_BUILD__ && Boolean(process.env.VITEST);
/** The same gate, read at the moment of the call: a test can lift it for a while (the update check's own tests). */
export const inTestBuild = (): boolean => (typeof __PEERLINK_TEST_BUILD__ === "undefined" || __PEERLINK_TEST_BUILD__) && Boolean(process.env.VITEST);
