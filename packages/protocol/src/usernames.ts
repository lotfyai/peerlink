// Usernames: one name for one person, unique on a relay. The form and the look-alike rule; which names are
// free is the relay's answer alone.

/** 4 to 20 letters a-z, numbers and single hyphens; it starts with a letter. */
const FORM = /^(?=.{4,20}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** The username in what a person typed ("@Sara" is "sara"), or null when the form is wrong. */
export function usernameOf(typed: unknown): string | null {
  const s = typeof typed === "string" ? typed.trim().replace(/^@/, "").toLowerCase() : "";
  return FORM.test(s) ? s : null;
}

/** The nearest correct form of a typed word, or null. It does not say that the name is free. */
export function usernameLike(typed: string): string | null {
  return usernameOf(
    typed
      .normalize("NFKD")
      .toLowerCase()
      .replace(/\p{M}/gu, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^[^a-z]+/, "")
      .slice(0, 20)
      .replace(/-+$/, ""),
  );
}

/**
 * Names that look the same have the same skeleton: "sara", "s-a-r-a" and "5ara" never belong to two people.
 * FROZEN: a name belongs to one person for ever, so a stricter rule would make two names that exist equal. Never
 * change it. (Each row at the relay also says which version of the rule it was made with.)
 */
export const SKELETON_RULE = 1;
export function usernameSkeleton(name: string): string {
  return name.replace(/-/g, "").replace(/0/g, "o").replace(/[1i]/g, "l").replace(/5/g, "s").replace(/rn/g, "m").replace(/vv/g, "w");
}
