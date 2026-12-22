// Password policy and hashing, shared by login, account creation and the
// changes made by administrators.
//
// bcrypt only reads the first 72 bytes of its input: a longer password would
// be cut without a word. New hashes therefore feed bcrypt a fixed-length
// digest of the whole password (HMAC-SHA-384, 64 characters, no NUL byte).
// They are stored with a prefix, so hashes written before this change keep
// working unchanged and are verified with plain bcrypt.
const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");

const BCRYPT_ROUNDS = 12;
const DIGEST_PREFIX = "hs384:";
// Domain separation only (this is not a secret): it makes the digest useless
// against plain SHA-384 lists leaked from other services.
const DIGEST_CONTEXT = "ets-dieu-merci/password/v1";

const MIN_LENGTH = 8;
const MAX_LENGTH = 128;

function digest(password) {
  // NFC: the same accented password typed on Android, iOS or Windows can be
  // encoded differently; it must stay the same password.
  return crypto.createHmac("sha384", DIGEST_CONTEXT).update(String(password).normalize("NFC"), "utf8").digest("base64");
}

async function hashPassword(password, rounds = BCRYPT_ROUNDS) {
  return DIGEST_PREFIX + (await bcrypt.hash(digest(password), rounds));
}

async function verifyPassword(password, stored) {
  if (typeof password !== "string" || typeof stored !== "string" || !stored) return false;
  return stored.startsWith(DIGEST_PREFIX)
    ? bcrypt.compare(digest(password), stored.slice(DIGEST_PREFIX.length))
    : bcrypt.compare(password, stored);
}

function hashRounds(stored) {
  return bcrypt.getRounds(stored.startsWith(DIGEST_PREFIX) ? stored.slice(DIGEST_PREFIX.length) : stored);
}

// Roots of the passwords tried first by attackers (French, English and the
// keyboard rows). "Motdepasse2026!" is as guessable as "motdepasse".
const COMMON_ROOTS = new Set([
  "password", "passwords", "passw", "pass", "passe", "motdepasse", "monmotdepasse", "mdp", "azerty", "azertyuiop",
  "qwerty", "qwertyuiop", "qwertz", "asdfgh", "asdfghjkl", "qsdfghjklm", "zxcvbn", "zxcvbnm", "wxcvbn", "admin",
  "administrator", "administrateur", "root", "user", "utilisateur", "login", "welcome", "bienvenue", "bonjour",
  "bonsoir", "salut", "hello", "iloveyou", "jetaime", "letmein", "changeme", "changezmoi", "secret", "soleil",
  "sunshine", "princess", "princesse", "dragon", "monkey", "football", "baseball", "superman", "batman", "master",
  "chocolat", "chocolate", "doudou", "loulou", "marseille", "jesus", "jesuschrist", "jesusest", "dieu", "dieuestgrand",
  "dieuestbon", "seigneur", "amour", "famille", "maman", "papa", "congo", "rdcongo", "kinshasa", "lubumbashi",
  "katanga", "mazembe", "tpmazembe", "caisse", "caissier", "boutique", "magasin", "test", "testtest", "abc", "abcd",
  "abcdef", "abcdefgh", "computer", "internet", "samsung", "iphone", "android", "whatsapp", "facebook", "google",
  "lushi", "drc", "rdc", "merci", "dieumerci", "etsdieumerci", "dancollection", "supervisor", "superviseur", "manager", "gestionnaire",
]);
const SEQUENCES = ["01234567890123456789", "98765432109876543210", "abcdefghijklmnopqrstuvwxyz", "zyxwvutsrqponmlkjihgfedcba",
  "azertyuiopqsdfghjklmwxcvbn", "qwertyuiopasdfghjklzxcvbnm"];

const simplify = (value) => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const unleet = (value) => value.replace(/[@4]/g, "a").replace(/0/g, "o").replace(/[1!|]/g, "i").replace(/3/g, "e").replace(/[$5]/g, "s").replace(/7/g, "t");
const lettersOnly = (value) => value.replace(/[^a-z]/g, "");

function isCommon(password) {
  const plain = simplify(password);
  const roots = [lettersOnly(plain), lettersOnly(unleet(plain)), lettersOnly(unleet(plain.replace(/[\d\W_]+$/, "")))];
  if (roots.some((root) => COMMON_ROOTS.has(root))) return true;
  const compact = plain.replace(/[\s._-]/g, "");
  // One short piece repeated ("abcabcabcabc", "111111111111").
  if (/^(.{1,6}?)\1+$/.test(compact)) return true;
  if (new Set(compact).size < 5) return true;
  // A keyboard, alphabet or digit run that makes up most of the password.
  let longest = 0;
  for (let from = 0; from < compact.length; from += 1) {
    for (let to = from + longest + 1; to <= compact.length; to += 1) {
      if (!SEQUENCES.some((row) => row.includes(compact.slice(from, to)))) break;
      longest = to - from;
    }
  }
  return longest >= 6 && compact.length - longest < 6;
}

function identifiersOf(user = {}) {
  const parts = [user.username, String(user.email || "").split("@")[0]];
  const values = parts.flatMap((part) => [part, ...String(part || "").split(/[\s._+-]+/)]);
  // The national part of the phone number: it is also what one signs in with.
  if (user.phone) values.push(String(user.phone).slice(-9));
  return [...new Set(values.map((value) => simplify(value).replace(/[\s._+-]/g, "")).filter((value) => value.length >= 4))];
}

/**
 * Checks a NEW password. Returns null when it is acceptable, otherwise
 * { code, message }. Existing accounts are never locked out: only passwords
 * being set (new account, reset, or an administrator's own change) go through this.
 */
function passwordProblem(password, user) {
  if (typeof password !== "string" || !password) return { code: "PASSWORD_REQUIRED", message: "Nouveau mot de passe requis" };
  if ([...password].length < MIN_LENGTH) {
    return { code: "PASSWORD_TOO_SHORT", message: "Le nouveau mot de passe doit comporter au moins 8 caractères" };
  }
  if (password.length > MAX_LENGTH) {
    return { code: "PASSWORD_TOO_LONG", message: "Le nouveau mot de passe ne peut pas dépasser 128 caractères" };
  }
  const compact = simplify(password).replace(/[\s._+-]/g, "");
  if (identifiersOf(user).some((value) => compact.includes(value))) {
    return { code: "PASSWORD_CONTAINS_IDENTIFIER", message: "Le nouveau mot de passe ne doit pas contenir le nom, l'e-mail ou le numéro du compte" };
  }
  if (isCommon(password)) {
    return { code: "PASSWORD_TOO_COMMON", message: "Ce mot de passe est trop courant ou trop facile à deviner" };
  }
  return null;
}

module.exports = {
  BCRYPT_ROUNDS,
  DIGEST_PREFIX,
  MAX_LENGTH,
  MIN_LENGTH,
  hashPassword,
  hashRounds,
  passwordProblem,
  verifyPassword,
};
