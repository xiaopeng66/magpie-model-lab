export const CLIENT_IDENTITIES = Object.freeze(["default", "codex"]);

export const CLIENT_IDENTITY_LABELS = Object.freeze({
  default: "默认",
  codex: "Codex",
});

export const CLIENT_IDENTITY_CHOICES = Object.freeze([
  ["default", "默认"],
  ["codex", "Codex"],
]);

const defaultInvalid = message => Object.assign(new Error(message), { status: 400 });

export function normalizeClientIdentity(value, { invalid = defaultInvalid } = {}) {
  if (value === undefined || value === null || value === "") return "default";
  if (typeof value === "string" && CLIENT_IDENTITIES.includes(value)) return value;
  throw invalid("客户端身份无效");
}

export function readClientIdentity(record) {
  return record?.clientIdentity === "codex" ? "codex" : "default";
}

export function clientIdentityField(value, options) {
  const identity = normalizeClientIdentity(value, options);
  return identity === "default" ? {} : { clientIdentity: identity };
}

export function clientIdentityLabel(value) {
  return CLIENT_IDENTITY_LABELS[value === "codex" ? "codex" : "default"];
}
