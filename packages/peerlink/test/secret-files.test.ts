// Always on, in every approval level: the contents of secret files are never sent.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { findSecretFileContent, secretFiles, shownPath } from "../src/secret-files.ts";

let dir = "";
let home = "";

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-sf-proj-"));
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-sf-home-"));
  await fs.writeFile(path.join(dir, ".env"), 'NODE_ENV=production\nPORT=8080\nSTRIPE_SECRET_KEY="sk_' + 'live_51Hx0000aaaa1111bbbb"\nDATABASE_URL=postgres://app:hunter2hunter2@db/prod\n'); // gitleaks:allow (fake test value)
  await fs.writeFile(path.join(dir, ".env.example"), "STRIPE_SECRET_KEY=put-your-key-here\n");
  await fs.writeFile(path.join(dir, ".dev.vars"), "IP_HASH_KEY=Zq8rT2mWk9LpX4vN\n"); // gitleaks:allow (fake test value)
  await fs.mkdir(path.join(home, ".ssh"));
  await fs.writeFile(path.join(home, ".ssh", "id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n-----END OPENSSH PRIVATE KEY-----\n"); // gitleaks:allow (fake test value)
  await fs.mkdir(path.join(home, ".aws"));
  await fs.writeFile(path.join(home, ".aws", "credentials"), "[default]\naws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYzEXAMPLEKEY\n");
});

afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(home, { recursive: true, force: true });
});

describe("secret file contents are never sent", () => {
  it("finds values from .env, .dev.vars, SSH keys and cloud credentials in outgoing text", () => {
    const files = secretFiles(dir, home);
    const hit = (t: string) => {
      const f = findSecretFileContent(t, files);
      return f ? shownPath(f, dir, home) : null;
    };
    expect(hit("the stripe key is sk_" + "live_51Hx0000aaaa1111bbbb, ok?")).toBe(".env");
    expect(hit("db: postgres://app:hunter2hunter2@db/prod")).toBe(".env");
    expect(hit("hash key Zq8rT2mWk9LpX4vN")).toBe(".dev.vars");
    expect(hit("b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW")).toBe("~/.ssh/id_ed25519");
    expect(hit("wJalrXUtnFEMI/K7MDENG/bPxRfiCYzEXAMPLEKEY")).toBe("~/.aws/credentials");
    // Split over lines is still found.
    expect(hit("wJalrXUtnFEMI/K7MDENG/\nbPxRfiCYzEXAMPLEKEY")).toBe("~/.aws/credentials");
  });

  it("does not block normal words that happen to be in .env (NODE_ENV=production), or example files", () => {
    const files = secretFiles(dir, home);
    for (const t of ["deployed to production on port 8080", "put-your-key-here", "see .env.example for the keys"]) {
      expect(findSecretFileContent(t, files), t).toBeNull();
    }
  });
});
