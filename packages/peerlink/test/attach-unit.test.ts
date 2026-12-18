// Which words of a message line are files (attach.ts): a file never leaves by accident.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { findAttachments } from "../src/attach.ts";

let dir: string;
let away: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "attach-"));
  away = mkdtempSync(path.join(os.tmpdir(), "attach-away-"));
  mkdirSync(path.join(dir, "docs"));
  mkdirSync(path.join(dir, "src"));
  writeFileSync(path.join(dir, "docs", "notes.md"), "# notes\n");
  writeFileSync(path.join(dir, "src", "app.ts"), "export {};\n");
  writeFileSync(path.join(away, "My Photo.png"), "x");
  writeFileSync(path.join(away, "plain.png"), "x");
  writeFileSync(path.join(away, ".env"), "A=1\n");
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(away, { recursive: true, force: true });
});

describe("attach rule", () => {
  it("@path attaches; the text keeps its own words", () => {
    const a = findAttachments("notes @docs/notes.md", dir, { dragged: false });
    expect(a.files).toEqual([path.join(dir, "docs", "notes.md")]);
    expect(a.marked).toEqual(a.files);
    expect(a.text).toBe("notes");
  });
  it("a relative path that is only named in a sentence attaches nothing", () => {
    const a = findAttachments("look at src/app.ts", dir, { dragged: true });
    expect(a.files).toEqual([]);
    expect(a.text).toBe("look at src/app.ts");
  });
  it("a dragged absolute path with spaces attaches: escaped, quoted, or plain", () => {
    const f = path.join(away, "My Photo.png");
    for (const line of [`here ${f.replace(/ /g, "\\ ")}`, `here '${f}'`, `here "${f}"`, `here ${f}`]) {
      const a = findAttachments(line, dir, { dragged: true });
      expect(a.files, line).toEqual([f]);
      expect(a.text, line).toBe("here");
    }
  });
  it("a dragged path attaches only in the person's own line; an agent's line needs the mark", () => {
    const f = path.join(away, "plain.png");
    expect(findAttachments(`see ${f}`, dir, { dragged: false }).files).toEqual([]);
    expect(findAttachments(`see @${f}`, dir, { dragged: false }).files).toEqual([f]);
  });
  it("@x that names no file is an error, not words; @sara and a mail address stay words", () => {
    expect(findAttachments("see @docs/gone.md", dir, { dragged: true }).missing).toEqual(["@docs/gone.md"]);
    const a = findAttachments("ask @sara or sara@example.com", dir, { dragged: true });
    expect(a.files).toEqual([]);
    expect(a.missing).toEqual([]);
  });
  it("a sign that ends the sentence is no part of the path", () => {
    const a = findAttachments("read @docs/notes.md.", dir, { dragged: true });
    expect(a.files).toEqual([path.join(dir, "docs", "notes.md")]);
    expect(a.text).toBe("read.");
  });
  it("only files: the text is empty", () => {
    expect(findAttachments("@docs/notes.md", dir, { dragged: false }).text).toBe("");
  });
  it("a secret file with no mark stays words; with the mark it attaches", () => {
    const f = path.join(away, ".env");
    const a = findAttachments(`the keys are in ${f}`, dir, { dragged: true });
    expect(a.files).toEqual([]);
    expect(a.secret).toEqual([f]);
    expect(a.text).toContain(f);
    expect(findAttachments(`@${f}`, dir, { dragged: true }).files).toEqual([f]);
  });
});
