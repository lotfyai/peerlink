import { expect, it } from "vitest";
import { isPrivateHost } from "../src/private-host.ts";

it("addresses and names inside a private network, in every spelling", async () => {
  for (const h of ["10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "127.0.0.2", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "[::1]", "[fd12::1]", "[fe80::1]", "[::ffff:10.0.0.1]", "printer.local", "db.internal", "nas.lan", "intranet", "localhost"])
    expect(await isPrivateHost(h), h).toBe(true);
  for (const h of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "[2606:4700::1111]"]) expect(await isPrivateHost(h), h).toBe(false);
});
