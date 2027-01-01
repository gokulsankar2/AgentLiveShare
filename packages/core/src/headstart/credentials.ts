// Credentials the way people type them — docs/ARCHITECTURE.md §2.6.
//
// §2.3's keyword rule needs `key = value` with at least 8 characters, which
// fits cards and config files. A prompt says "log in as admin / Passw0rd!" or
// "DB_PASS=hunter2". These checks are too eager to redact with: a wrong hit
// here only means that one request isn't shared. All quantifiers next to each
// other are bounded or can't overlap, so matching stays linear in practice.

const Q = "[\"'`(]?";
/** A word that introduces a credential. `_` counts as a boundary: DB_PASS, api_key. */
const WORD = `(?<![A-Za-z])(?:pass(?:word|wd|phrase|code)?|pwd|pw|creds?|credentials?|secret|token|otp|[2m]fa|pin|(?:(?:api|access|private|secret|deploy|ssh|license|signing|encryption)[ _-]?)?key|(?:recovery|backup|verification|login|auth)[ _-]codes?|passwort|kennwort|contrase(?:ñ|n)a|mot de passe|senha)(?![A-Za-z])`;
const PASSWORD = `(?<![A-Za-z])(?:pass(?:word|wd|phrase|code)|pwd|pw|passwort|kennwort|contrase(?:ñ|n)a|mot de passe|senha)(?![A-Za-z])`;
/** Letters and digits mixed, from 5 characters: "hunter2", not "required" or "v2". */
const MIXED = String.raw`(?=[^\s"'\x60]{0,200}\d)(?=[^\s"'\x60]{0,200}[A-Za-z])[^\s"'\x60]{5,}`;
/** Mixed words that are talk about software, not values. */
const TECHNICAL =
  /^(?:[(<[]?(?:sha|md|aes|rsa|hs|rs|es|ed|x|oauth|base|utf|http|argon|pbkdf|ipv|web|h|p|k|s|i|l|a)-?\d+(?:[-_/.]?\w+)?|v?\d+(?:[.x]\d*)*(?:-?(?:bytes?|bits?|chars?|characters?|digits?|days?|hours?|h|min|mins|minutes?|seconds?|secs?|ms|s|m|d|px|rem|em|kb|mb|gb|%|th|st|nd|rd))?|(?:step|phase|part|issue|pr|task|week|day|q|level|tier|node|next|vue|react|python|bcrypt|round|version|es|test|option)-?\d+|[\w./@-]*\.(?:[cm]?[jt]sx?|json|ya?ml|md|py|go|rs|rb|java|sql|sh|css|html|env|toml))[).,;:!?\]>]*$/i;
/** What follows "the password is" when no password follows. */
const NOT_A_VALUE =
  /^(?:\w+(?:ed|ing|able|ible|ent|ect|id|ty|ly)|an?|the|at|in|on|to|too|not|no|never|always|only|also|still|now|just|being|been|both|either|each|any|as|by|for|from|with|of|or|and|but|if|when|then|than|that|this|what|where|how|why|so|very|more|less|least|most|long|short|strong|weak|wrong|right|sent|set|kept|held|shown|hidden|given|taken|written|okay|ok|fine|good|bad|safe|new|old|null|undefined|true|false|string|number|boolean|optional|plain|part|there|here|up|out|off|under|over|good|same|different|unique|stale|gone|lost|broken|stolen|blank|per|one|two|our|your|my|their|its|typeof|await)[.,;:!?)]*$/i;

const PATTERNS: readonly { re: RegExp; benign?: RegExp }[] = [
  // "pass hunter2", "set API_KEY to abcd1234efgh", "the db password's hunter2"
  { re: new RegExp(`${WORD}[^\\n]{0,30}?(?:[\\s=:→]|'s )${Q}(${MIXED})`, "gi"), benign: TECHNICAL },
  // "the otp is 482913", "pin: 4921"
  {
    re: /(?<![A-Za-z])(?:otp|[2m]fa|pin|pass ?code|(?:recovery|backup|verification|login|auth)[ _-]codes?)(?![A-Za-z])[^\n]{0,15}?[\s=:]["'`(]?(\d{4,8})(?!\w)/gi,
  },
  // password = correct horse, the password is "correct horse"
  {
    re: new RegExp(
      `${PASSWORD}["'\`)]?(?:\\s{0,3}=\\s{0,3}["'\`]?|(?:'s|\\s{0,3}:|\\s{1,3}(?:is|ist|es|est|é))\\s{1,3}["'\`])([^\\s"'\`=>$<{[(][^\\s"'\`]{2,})`,
      "gi",
    ),
    benign:
      /^(?:required|optional|string|number|boolean|null|undefined|true|false|await|process\..*)[,;)]*$/i,
  },
  // "my password is swordfish", "Passwort ist geheim"
  {
    re: new RegExp(
      `${PASSWORD}["'\`)]?(?:\\s{0,3}(?::|→|->)\\s{0,3}|'s\\s{1,3}|\\s{1,3}(?:is|ist|es|est|é)\\s{1,3})([^\\s"'\`]{3,})`,
      "gi",
    ),
    benign: NOT_A_VALUE,
  },
  // DB_PASS=x, PGPASSWORD=x, but not DB_PASS=$DB_PASS or DB_PASS=<yours>
  {
    re: /(?:PASS|PWD|SECRET|TOKEN|KEY|CRED)[A-Z_]{0,20}=["']?([^\s"'$<{[(][^\s"']{2,})/g,
    benign: /^(?:process\.|os\.)/,
  },
  // Command lines: --password x, sshpass -p x, mysql -px, curl -u user:x
  { re: /--(?:password|passwd|pass|token|secret|api-key)[= ]["']?([^\s"'$<{[(-][^\s"']{2,})/gi },
  { re: /\bsshpass\s{1,3}-p\s{0,3}(\S{3,})/gi },
  { re: /\b(?:mysql|mysqldump|mariadb)\b[^\n]{0,80}?\s-p([^\s$]{3,})/gi },
  { re: /\s(?:-u|--user)[= ]["']?[^\s:"']{1,60}:([^\s$"']{3,})/g },
  // "log in as admin / Passw0rd!", "creds are admin:hunter2"
  {
    re: new RegExp(
      `(?<![A-Za-z])(?:as|with|using|are|is|creds?|credentials?|user(?:name)?|login|account)\\s{1,3}${Q}[\\w.@+-]{2,40}["'\`]?\\s{0,2}[/:]\\s{0,2}${Q}(${MIXED})`,
      "gi",
    ),
    benign: TECHNICAL,
  },
  // Signed links: ?sig=…, &token=…
  {
    re: /[?&](?:sig|signature|token|key|auth|code|secret|password|access_token|x-amz-[a-z-]{1,30})=([^\s&"']{6,})/gi,
  },
];

/** Whether a request seems to give a password, key or code in words, a command or a link. */
export function mentionsCredential(text: string): boolean {
  // What §2.3 has masked already isn't a value any more ("[REDACTED:ipv4]" would look like one).
  const left = text.replace(/\[REDACTED:[a-z0-9_]+\]/g, "…");
  return PATTERNS.some(({ re, benign }) => {
    for (const m of left.matchAll(re)) if (!benign?.test(m[1] ?? "")) return true;
    return false;
  });
}
