window.__ModuleLoader__.load({
	id: "@joekytc/dsh-swarm",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		"use strict";
		var __defProp = Object.defineProperty;
		var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
		var __getOwnPropNames = Object.getOwnPropertyNames;
		var __hasOwnProp = Object.prototype.hasOwnProperty;
		var __export = (target, all) => {
		  for (var name2 in all)
		    __defProp(target, name2, { get: all[name2], enumerable: true });
		};
		var __copyProps = (to, from, except, desc) => {
		  if (from && typeof from === "object" || typeof from === "function") {
		    for (let key of __getOwnPropNames(from))
		      if (!__hasOwnProp.call(to, key) && key !== except)
		        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
		  }
		  return to;
		};
		var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

		// client/index.ts
		var index_exports = {};
		__export(index_exports, {
		  apply: () => apply,
		  inject: () => inject,
		  name: () => name
		});
		module.exports = __toCommonJS(index_exports);

		// client/KanbanTab.tsx
		var import_react8 = require("react");

		// src/domain/tdd-plan-fingerprint.ts
		function sha256Utf8(input) {
		  const bytes = new TextEncoder().encode(input);
		  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
		  const padded = new Uint8Array(paddedLength);
		  padded.set(bytes);
		  padded[bytes.length] = 128;
		  const view = new DataView(padded.buffer);
		  const bitLength = bytes.length * 8;
		  view.setUint32(paddedLength - 8, Math.floor(bitLength / 4294967296), false);
		  view.setUint32(paddedLength - 4, bitLength >>> 0, false);
		  const k = [
		    1116352408,
		    1899447441,
		    3049323471,
		    3921009573,
		    961987163,
		    1508970993,
		    2453635748,
		    2870763221,
		    3624381080,
		    310598401,
		    607225278,
		    1426881987,
		    1925078388,
		    2162078206,
		    2614888103,
		    3248222580,
		    3835390401,
		    4022224774,
		    264347078,
		    604807628,
		    770255983,
		    1249150122,
		    1555081692,
		    1996064986,
		    2554220882,
		    2821834349,
		    2952996808,
		    3210313671,
		    3336571891,
		    3584528711,
		    113926993,
		    338241895,
		    666307205,
		    773529912,
		    1294757372,
		    1396182291,
		    1695183700,
		    1986661051,
		    2177026350,
		    2456956037,
		    2730485921,
		    2820302411,
		    3259730800,
		    3345764771,
		    3516065817,
		    3600352804,
		    4094571909,
		    275423344,
		    430227734,
		    506948616,
		    659060556,
		    883997877,
		    958139571,
		    1322822218,
		    1537002063,
		    1747873779,
		    1955562222,
		    2024104815,
		    2227730452,
		    2361852424,
		    2428436474,
		    2756734187,
		    3204031479,
		    3329325298
		  ];
		  const h = [1779033703, 3144134277, 1013904242, 2773480762, 1359893119, 2600822924, 528734635, 1541459225];
		  const w = new Uint32Array(64);
		  const rotr = (x, n) => x >>> n | x << 32 - n;
		  for (let offset = 0; offset < paddedLength; offset += 64) {
		    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
		    for (let i = 16; i < 64; i++) {
		      const x = w[i - 15], y = w[i - 2];
		      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ x >>> 3;
		      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ y >>> 10;
		      w[i] = w[i - 16] + s0 + w[i - 7] + s1 >>> 0;
		    }
		    let [a, b, c, d, e, f, g, z] = h;
		    for (let i = 0; i < 64; i++) {
		      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
		      const choice = e & f ^ ~e & g;
		      const t1 = z + s1 + choice + k[i] + w[i] >>> 0;
		      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
		      const majority = a & b ^ a & c ^ b & c;
		      const t2 = s0 + majority >>> 0;
		      [z, g, f, e, d, c, b, a] = [g, f, e, d + t1 >>> 0, c, b, a, t1 + t2 >>> 0];
		    }
		    h[0] = h[0] + a >>> 0;
		    h[1] = h[1] + b >>> 0;
		    h[2] = h[2] + c >>> 0;
		    h[3] = h[3] + d >>> 0;
		    h[4] = h[4] + e >>> 0;
		    h[5] = h[5] + f >>> 0;
		    h[6] = h[6] + g >>> 0;
		    h[7] = h[7] + z >>> 0;
		  }
		  return h.map((word) => word.toString(16).padStart(8, "0")).join("");
		}
		function tddPlanSha256(plan) {
		  return sha256Utf8(JSON.stringify(plan ?? null) ?? "null");
		}

		// src/domain/execution-contract.ts
		function validateBranchSemantics(branches) {
		  if (branches.baseBranch !== void 0 && branches.baseBranch !== branches.targetBranch && branches.mergeTarget === void 0) {
		    return { code: "branch-semantics-incomplete", nextAction: "When baseBranch differs from targetBranch, explicitly provide mergeTarget or null and retry." };
		  }
		  if (branches.mergeTarget === "main" || branches.mergeTarget === "master") {
		    return { code: "protected-merge-target", nextAction: "Protected main/master mergeTarget requires manual review; select another mergeTarget or null and retry." };
		  }
		  return null;
		}
		function canonicalDigest(value) {
		  const ancestors = /* @__PURE__ */ new Set();
		  function encode(input) {
		    if (input === null) return "null";
		    if (typeof input === "string" || typeof input === "boolean") return JSON.stringify(input);
		    if (typeof input === "number" && Number.isFinite(input)) return JSON.stringify(input);
		    if (typeof input !== "object") throw new TypeError("Expected a JSON value");
		    if (ancestors.has(input)) throw new TypeError("Cyclic JSON value");
		    const prototype = Object.getPrototypeOf(input);
		    if (!Array.isArray(input) && prototype !== Object.prototype && prototype !== null) throw new TypeError("Expected a plain JSON object");
		    ancestors.add(input);
		    try {
		      if (Array.isArray(input)) {
		        if (Reflect.ownKeys(input).length !== input.length + 1) throw new TypeError("Invalid JSON array properties");
		        return "[" + Array.from({ length: input.length }, (_, i) => {
		          if (!Object.hasOwn(input, i)) throw new TypeError("Sparse JSON array");
		          return encode(input[i]);
		        }).join(",") + "]";
		      }
		      const keys = Reflect.ownKeys(input);
		      if (keys.some((key) => typeof key !== "string")) throw new TypeError("Invalid JSON object key");
		      return "{" + keys.sort().map((key) => {
		        const descriptor = Object.getOwnPropertyDescriptor(input, key);
		        if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) throw new TypeError("Invalid JSON property");
		        return JSON.stringify(key) + ":" + encode(descriptor.value);
		      }).join(",") + "}";
		    } finally {
		      ancestors.delete(input);
		    }
		  }
		  return sha256Utf8(encode(value));
		}

		// src/domain/path-containment.ts
		function isDrivePath(value) {
		  return /^[A-Za-z]:[\\/]/.test(value);
		}
		var WINDOWS_RESERVED_SEGMENT = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
		function hasInvalidWindowsSegment(value, start) {
		  return value.slice(start).split(/[\\/]/).some((part) => part === "" || part === "." || part === ".." ? false : /[<>:"|?*]/.test(part) || /[. ]$/.test(part) || WINDOWS_RESERVED_SEGMENT.test(part));
		}
		function isAbsoluteLocalPath(value) {
		  if (typeof value !== "string" || !value || value !== value.trim() || /[\u0000-\u001f]/.test(value)) return false;
		  if (isDrivePath(value)) return !hasInvalidWindowsSegment(value, 2);
		  return /^\/(?![\\/])/.test(value);
		}
		function localPathSegments(value) {
		  return isDrivePath(value) ? value.replaceAll("\\", "/") : value;
		}
		function localPathComparisonKey(value) {
		  const canonical = lexicalCanonicalizePath(value);
		  return isDrivePath(value) ? canonical.toLowerCase() : canonical;
		}
		function lexicalCanonicalizePath(input) {
		  const drive = isDrivePath(input) ? input.slice(0, 2) : "";
		  const rooted = localPathSegments(input).slice(drive.length);
		  const parts = [];
		  for (const segment of rooted.split("/")) {
		    if (segment === "" || segment === ".") continue;
		    if (segment === "..") {
		      parts.pop();
		      continue;
		    }
		    parts.push(segment);
		  }
		  return drive + "/" + parts.join("/");
		}
		function relativeAbsolutePosix(from, to) {
		  const fromParts = from.split("/").filter((segment) => segment !== "");
		  const toParts = to.split("/").filter((segment) => segment !== "");
		  let common = 0;
		  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) common++;
		  const segments = [
		    ...new Array(fromParts.length - common).fill(".."),
		    ...toParts.slice(common)
		  ];
		  const rel = segments.join("/");
		  return rel === "" ? "." : rel;
		}
		function classifyPathContainment(child, parent, canonicalize = lexicalCanonicalizePath) {
		  try {
		    if (!isAbsoluteLocalPath(child) || !isAbsoluteLocalPath(parent) || isDrivePath(child) !== isDrivePath(parent) || isDrivePath(child) && child.slice(0, 2).toLowerCase() !== parent.slice(0, 2).toLowerCase()) {
		      return { kind: "unresolved" };
		    }
		    const targetPath = localPathSegments(canonicalize(child));
		    const workspacePath = localPathSegments(canonicalize(parent));
		    const fold = (value) => isDrivePath(value) ? value.toLowerCase() : value;
		    const rel = relativeAbsolutePosix(fold(workspacePath), fold(targetPath));
		    const inside = rel === "" || rel !== ".." && !rel.startsWith("../") && !rel.startsWith("/");
		    return { kind: inside ? "inside" : "outside", targetPath, workspacePath };
		  } catch {
		    return { kind: "unresolved" };
		  }
		}
		function isPathInside(child, parent, canonicalize = lexicalCanonicalizePath) {
		  return classifyPathContainment(child, parent, canonicalize).kind === "inside";
		}

		// src/domain/contract-policy.ts
		function withPath(check, pathOf) {
		  return Object.assign(check, { pathOf });
		}
		var fieldPath = (path, key) => path ? `${path}.${key}` : key;
		var text = (value) => typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
		var bool = (value) => typeof value === "boolean";
		var nullable = (check) => withPath(
		  (value) => value === null || check(value),
		  (value, path) => value === null || check(value) ? null : check.pathOf?.(value, path) ?? path
		);
		var list = (check) => withPath(
		  (value) => Array.isArray(value) && value.every(check),
		  (value, path) => {
		    if (!Array.isArray(value)) return path || "$";
		    for (let i = 0; i < value.length; i++) {
		      if (!check(value[i])) {
		        const itemPath = `${path}[${i}]`;
		        return check.pathOf?.(value[i], itemPath) ?? itemPath;
		      }
		    }
		    return null;
		  }
		);
		var strings = list(text);
		var relative = (value) => text(value) && typeof value === "string" && !value.startsWith("/") && !value.includes("\\") && !/^[a-zA-Z]:/.test(value) && value.split("/").every((part) => part !== ".." && part !== "");
		var file = (value) => relative(value) && value !== "." && typeof value === "string" && !value.split("/").includes(".");
		var absolute = (value) => text(value) && isAbsoluteLocalPath(value);
		var executionMode = (value) => value === "checkout" || value === "in-repo-worktree";
		var executionSourceScheme = /^[a-zA-Z][a-zA-Z0-9+._-]*:/;
		var executionSourceWhitespace = /\s/;
		function repoSourcePrefix(repoDir) {
		  if (!repoDir) return null;
		  const trimmed = localPathSegments(repoDir).replace(/\/+$/, "");
		  const name2 = trimmed.slice(trimmed.lastIndexOf("/") + 1);
		  return name2 && name2 !== "." && name2 !== ".." ? name2 + "/" : null;
		}
		function sourceCandidate(ref) {
		  const value = ref.trim();
		  if (!value || executionSourceWhitespace.test(value)) return null;
		  const path = value.split("#", 1)[0] ?? "";
		  if (executionSourceScheme.test(path) && !/^[^:/]+[.][^:/]+:[0-9]+(?:-[0-9]+)?$/.test(path)) return null;
		  return path.replace(/:[0-9]+(?:-[0-9]+)?$/, "");
		}
		function executionSourceIssue(ref, repos, selected) {
		  const path = sourceCandidate(ref);
		  if (path === null) return null;
		  if (!file(path) || path.includes(String.fromCharCode(0))) return "invalid-path";
		  const matches2 = repos.flatMap((repo, index) => {
		    const prefix = repoSourcePrefix(repo);
		    return prefix && path.startsWith(prefix) ? [index] : [];
		  });
		  if (matches2.length > 1) return "ambiguous-repository";
		  return matches2.length && matches2[0] !== selected ? "wrong-repository" : null;
		}
		function shape(fields) {
		  return withPath((value) => {
		    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
		    const record3 = value;
		    return Object.keys(record3).length === Object.keys(fields).length && Object.entries(fields).every(([key, check]) => Object.hasOwn(record3, key) && check(record3[key]));
		  }, (value, path) => {
		    if (value === null || typeof value !== "object" || Array.isArray(value)) return path || "$";
		    const record3 = value;
		    const extra = Object.keys(record3).find((key) => !Object.hasOwn(fields, key));
		    if (extra !== void 0) return fieldPath(path, extra);
		    const missing = Object.keys(fields).find((key) => !Object.hasOwn(record3, key));
		    if (missing !== void 0) return fieldPath(path, missing);
		    for (const [key, check] of Object.entries(fields)) {
		      if (!check(record3[key])) {
		        const childPath = fieldPath(path, key);
		        return check.pathOf?.(record3[key], childPath) ?? childPath;
		      }
		    }
		    return null;
		  });
		}
		var method = (value) => typeof value === "string" && ["automated", "docs-only", "approved-gap"].includes(value);
		var grant = shape({ name: text, requestedRange: text, scope: (value) => value === "project-dev" || value === "project-prod", installDir: relative });
		var repoBinding = withPath(
		  (value) => {
		    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
		    const record3 = value;
		    const keys = Object.keys(record3);
		    return keys.every((key) => ["repoDir", "commonGitDir", "baselineSha", "targetBranch", "baseBranch", "mergeTarget", "executionDir", "executionMode", "worktreeName"].includes(key)) && Object.hasOwn(record3, "repoDir") && absolute(record3.repoDir) && Object.hasOwn(record3, "commonGitDir") && nullable(absolute)(record3.commonGitDir) && Object.hasOwn(record3, "baselineSha") && nullable(text)(record3.baselineSha) && Object.hasOwn(record3, "targetBranch") && text(record3.targetBranch) && (!Object.hasOwn(record3, "baseBranch") || text(record3.baseBranch)) && (!Object.hasOwn(record3, "mergeTarget") || nullable(text)(record3.mergeTarget)) && (!Object.hasOwn(record3, "executionDir") || absolute(record3.executionDir)) && (!Object.hasOwn(record3, "executionMode") || executionMode(record3.executionMode)) && (!Object.hasOwn(record3, "worktreeName") || text(record3.worktreeName) && /^[A-Za-z0-9._-]+$/.test(String(record3.worktreeName)));
		  },
		  (value, path) => {
		    if (value === null || typeof value !== "object" || Array.isArray(value)) return path || "$";
		    const record3 = value;
		    const extra = Object.keys(record3).find((key) => !["repoDir", "commonGitDir", "baselineSha", "targetBranch", "baseBranch", "mergeTarget", "executionDir", "executionMode", "worktreeName"].includes(key));
		    if (extra) return fieldPath(path, extra);
		    if (!Object.hasOwn(record3, "repoDir")) return fieldPath(path, "repoDir");
		    if (!absolute(record3.repoDir)) return fieldPath(path, "repoDir");
		    if (!Object.hasOwn(record3, "commonGitDir") || !nullable(absolute)(record3.commonGitDir)) return fieldPath(path, "commonGitDir");
		    if (!Object.hasOwn(record3, "baselineSha") || !nullable(text)(record3.baselineSha)) return fieldPath(path, "baselineSha");
		    if (!Object.hasOwn(record3, "targetBranch") || !text(record3.targetBranch)) return fieldPath(path, "targetBranch");
		    if (Object.hasOwn(record3, "baseBranch") && !text(record3.baseBranch)) return fieldPath(path, "baseBranch");
		    if (Object.hasOwn(record3, "mergeTarget") && !nullable(text)(record3.mergeTarget)) return fieldPath(path, "mergeTarget");
		    if (Object.hasOwn(record3, "executionDir") && !absolute(record3.executionDir)) return fieldPath(path, "executionDir");
		    if (Object.hasOwn(record3, "executionMode") && !executionMode(record3.executionMode)) return fieldPath(path, "executionMode");
		    if (Object.hasOwn(record3, "worktreeName") && (!text(record3.worktreeName) || !/^[A-Za-z0-9._-]+$/.test(String(record3.worktreeName)))) return fieldPath(path, "worktreeName");
		    return null;
		  }
		);
		var nonNegativeInteger = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
		var checkPackageDir = (value) => value === "." || typeof value === "string" && value.startsWith("./") && file(value.slice(2)) && /^[a-zA-Z0-9_./-]+$/.test(value) && !value.split("/").includes("...");
		var verificationScope = (value) => {
		  if (!value || typeof value !== "object") return false;
		  const kind = value["kind"];
		  const binding = {
		    kind: (input) => input === kind,
		    repoIndex: nonNegativeInteger,
		    cwd: (input) => input === "." || file(input)
		  };
		  if (kind === "files") return shape({ ...binding, files: list(file) })(value);
		  if (kind === "go-packages") return shape({ ...binding, packages: list(checkPackageDir) })(value);
		  return kind === "repository" && shape({ ...binding, constraintIndex: nonNegativeInteger })(value);
		};
		var baseVerificationRequirement = { targetId: text, layer: text, method, gapId: nullable(text) };
		var verificationRequirement = (value) => value !== null && typeof value === "object" && Object.hasOwn(value, "scope") ? shape({ ...baseVerificationRequirement, scope: verificationScope })(value) : shape(baseVerificationRequirement)(value);
		var policyFields = {
		  repo: repoBinding,
		  targets: list(shape({ id: text, text, mandatory: bool })),
		  runnerConstraints: strings,
		  dependencyGrants: list(grant),
		  environmentEffects: strings,
		  verificationRequirements: list(verificationRequirement),
		  exactFiles: list(file),
		  gaps: list(shape({ id: text, targetIds: strings, reason: text, alternatives: strings, remainingRisk: text, environment: strings })),
		  featurePushRequired: bool
		};
		function policyShapeErrorPath(value) {
		  if (value === null || typeof value !== "object" || Array.isArray(value)) return "$";
		  const record3 = value;
		  const fields = {
		    ...policyFields,
		    ...Object.hasOwn(record3, "strictRedAudit") ? { strictRedAudit: bool } : {},
		    ...Object.hasOwn(record3, "runnerConstraintKinds") ? {
		      runnerConstraintKinds: list((value2) => value2 === "project-recommendation" || value2 === "user-requirement")
		    } : {},
		    ...Object.hasOwn(record3, "additionalRepos") ? { additionalRepos: list(repoBinding) } : {}
		  };
		  const check = shape(fields);
		  if (check(value)) return null;
		  return check.pathOf?.(value, "") ?? "$";
		}
		function invalid(path, nextAction = "Correct the policy structure or explicit references") {
		  return { ok: false, kind: "correctable", code: "invalid-policy", paths: [path], evidenceRefs: [], nextAction };
		}
		function canonicalJsonIssue(value, path = "", ancestors = /* @__PURE__ */ new Set()) {
		  const at = path || "$";
		  if (value === null || typeof value === "string" || typeof value === "boolean") return null;
		  if (typeof value === "number") return Number.isFinite(value) ? null : { path: at, reason: "Non-finite number is not a JSON value" };
		  if (typeof value !== "object") {
		    const kind = value === void 0 ? "Undefined" : typeof value === "function" ? "Function" : typeof value === "symbol" ? "Symbol" : typeof value === "bigint" ? "BigInt" : "Value";
		    return { path: at, reason: `${kind} is not a JSON value` };
		  }
		  try {
		    if (ancestors.has(value)) return { path: at, reason: "Cyclic JSON value" };
		    const array = Array.isArray(value);
		    const prototype = Object.getPrototypeOf(value);
		    if (!array && prototype !== Object.prototype && prototype !== null) return { path: at, reason: "Expected a plain JSON object" };
		    ancestors.add(value);
		    try {
		      const keys = Reflect.ownKeys(value);
		      if (array) {
		        const items = value;
		        if (keys.length !== items.length + 1) return { path: at, reason: "Invalid JSON array properties" };
		        for (let index = 0; index < items.length; index++) {
		          const itemPath = `${path}[${index}]`;
		          if (!Object.hasOwn(items, index)) return { path: itemPath, reason: "Sparse JSON array" };
		          const descriptor = Object.getOwnPropertyDescriptor(items, String(index));
		          if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return { path: itemPath, reason: "Invalid JSON property" };
		          const nested = canonicalJsonIssue(descriptor.value, itemPath, ancestors);
		          if (nested) return nested;
		        }
		        return null;
		      }
		      if (keys.some((key) => typeof key !== "string")) return { path: at, reason: "Invalid JSON object key" };
		      for (const key of keys.sort()) {
		        const childPath = path ? `${path}.${key}` : key;
		        const descriptor = Object.getOwnPropertyDescriptor(value, key);
		        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return { path: childPath, reason: "Invalid JSON property" };
		        const nested = canonicalJsonIssue(descriptor.value, childPath, ancestors);
		        if (nested) return nested;
		      }
		      return null;
		    } finally {
		      ancestors.delete(value);
		    }
		  } catch {
		    return { path: at, reason: "Could not inspect JSON structure safely" };
		  }
		}
		var unique = (values) => new Set(values).size === values.length;
		function validatePolicy(raw) {
		  const jsonIssue = canonicalJsonIssue(raw);
		  if (jsonIssue) return invalid(jsonIssue.path, `${jsonIssue.reason} at ${jsonIssue.path}; replace it with a plain JSON value.`);
		  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return invalid("$", "Expected a plain PolicyBody object at $; provide an object with the required policy fields.");
		  try {
		    canonicalDigest(raw);
		  } catch {
		    return invalid("$", "Policy cannot be canonicalized safely at $; provide plain JSON fields only.");
		  }
		  let shapeErrorPath;
		  try {
		    shapeErrorPath = policyShapeErrorPath(raw);
		  } catch {
		    return invalid("$", "Policy fields could not be inspected safely at $.");
		  }
		  if (shapeErrorPath !== null) return invalid(shapeErrorPath);
		  const policy = raw;
		  const allBindings = approvedRepoBindings(policy);
		  const seenRepos = /* @__PURE__ */ new Set();
		  let duplicateIndex = -1;
		  for (const [index, repo] of allBindings.entries()) {
		    const repoKey = localPathComparisonKey(repo.repoDir);
		    if (duplicateIndex === -1 && seenRepos.has(repoKey)) duplicateIndex = index;
		    seenRepos.add(repoKey);
		    const path = index === 0 ? "repo" : `additionalRepos[${index - 1}]`;
		    const issue = validateBranchSemantics(repo);
		    if (issue) return { ok: false, kind: "correctable", code: issue.code, paths: [path], evidenceRefs: [], nextAction: issue.nextAction };
		    if (repo.mergeTarget === null && policy.featurePushRequired) {
		      return { ok: false, kind: "correctable", code: "merge-target-push-conflict", paths: [path], evidenceRefs: [], nextAction: "A null mergeTarget requires no push; set mergeTarget to a branch or featurePushRequired to false, then retry." };
		    }
		  }
		  if (duplicateIndex > 0) {
		    return { ok: false, kind: "correctable", code: "invalid-policy", paths: [`additionalRepos[${duplicateIndex - 1}].repoDir`], evidenceRefs: [], nextAction: "Approved repository bindings must be unique and must not repeat the primary repository; remove the duplicate and retry." };
		  }
		  if (policy.runnerConstraintKinds && policy.runnerConstraintKinds.length !== policy.runnerConstraints.length) {
		    return invalid("runnerConstraintKinds", "Classify every runner constraint exactly once.");
		  }
		  const targets = new Set(policy.targets.map((target) => target.id));
		  if (!targets.size || targets.size !== policy.targets.length) return invalid("targets");
		  if (!unique(policy.gaps.map((gap) => gap.id))) return invalid("gaps");
		  if (!unique(policy.exactFiles)) return invalid("exactFiles");
		  if (!unique(policy.dependencyGrants.map((value) => canonicalDigest(value)))) return invalid("dependencyGrants");
		  for (const gap of policy.gaps) {
		    if (!gap.targetIds.length || !unique(gap.targetIds) || gap.targetIds.some((id) => !targets.has(id))) return invalid("gaps");
		  }
		  if (!unique(policy.verificationRequirements.map((value) => canonicalDigest(value)))) return invalid("verificationRequirements");
		  for (const requirement of policy.verificationRequirements) {
		    if (!targets.has(requirement.targetId)) return invalid("verificationRequirements");
		    const scope = requirement.scope;
		    if (scope) {
		      if (requirement.method !== "automated" || scope.repoIndex >= allBindings.length) return invalid("verificationRequirements.scope");
		      if (scope.kind === "repository") {
		        if (policy.runnerConstraintKinds?.[scope.constraintIndex] !== "user-requirement") return invalid("verificationRequirements.scope.constraintIndex");
		      } else {
		        const targets2 = scope.kind === "files" ? scope.files : scope.packages;
		        if (!targets2.length || !unique(targets2)) return invalid("verificationRequirements.scope");
		      }
		    }
		    if (requirement.method === "approved-gap") {
		      const gap = policy.gaps.find((value) => value.id === requirement.gapId);
		      if (!gap || !gap.targetIds.includes(requirement.targetId)) return invalid("verificationRequirements");
		    } else if (requirement.gapId !== null) return invalid("verificationRequirements");
		  }
		  if (policy.targets.some((target) => target.mandatory && !policy.verificationRequirements.some((requirement) => requirement.targetId === target.id))) return invalid("verificationRequirements");
		  return { ok: true, value: policy };
		}
		var refShape = shape({ id: text, revision: (value) => Number.isInteger(value) && Number(value) > 0, digest: (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value) });
		var artifactShape = shape({ path: text, sha256: (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value), mediaType: text, complete: bool });
		var itemFields = { id: text, obligationIds: strings, targetIds: strings, method, layer: text, runner: nullable(text), argv: list((value) => typeof value === "string" && !value.includes("\0")), cwd: relative, sourceRefs: strings, selection: shape({ kind: (value) => value === "files" || value === "patterns" || value === "discovery", values: strings }), expectedAssertions: strings, evidenceRequirements: strings, gapId: nullable(text) };
		var itemShape = withPath(
		  (value) => {
		    const record3 = value && typeof value === "object" && !Array.isArray(value) ? value : null;
		    return shape({
		      ...itemFields,
		      ...record3 && Object.hasOwn(record3, "verificationType") ? { verificationType: (value2) => value2 === "test" || value2 === "command" } : {},
		      ...record3 && Object.hasOwn(record3, "repoIndex") ? { repoIndex: (value2) => Number.isSafeInteger(value2) && Number(value2) >= 0 } : {}
		    })(value);
		  },
		  (value, path) => {
		    const record3 = value && typeof value === "object" && !Array.isArray(value) ? value : null;
		    const check = shape({
		      ...itemFields,
		      ...record3 && Object.hasOwn(record3, "verificationType") ? { verificationType: (value2) => value2 === "test" || value2 === "command" } : {},
		      ...record3 && Object.hasOwn(record3, "repoIndex") ? { repoIndex: (value2) => Number.isSafeInteger(value2) && Number(value2) >= 0 } : {}
		    });
		    return check.pathOf?.(value, path) ?? path;
		  }
		);
		var planShape = shape({ policyRef: refShape, items: list(itemShape), constraintEvidence: list(shape({ constraintIndex: (value) => Number.isInteger(value) && Number(value) >= 0, sourceRefs: strings, explanation: text })), artifactRefs: list(artifactShape), bootstrap: list(shape({ argv: strings, writes: list(relative) })), dependencies: list(shape({ grant, observedVersion: nullable(text) })) });
		function planError(path, kind = "correctable") {
		  return { ok: false, kind, code: "invalid-plan", paths: [path], evidenceRefs: [], nextAction: kind === "needs-evidence" ? "Provide the missing analysis sources" : "Correct the plan against the approved policy" };
		}
		function validatePlan(raw, policy) {
		  try {
		    canonicalDigest(raw);
		  } catch {
		    return planError("$");
		  }
		  if (!planShape(raw)) return planError(planShape.pathOf?.(raw, "") || "$");
		  const plan = raw;
		  if (canonicalDigest(plan.policyRef) !== canonicalDigest(policy.ref)) return planError("policyRef");
		  if (!validatePolicy(policy.body).ok) return planError("policy");
		  if (!unique(plan.items.map((item) => item.id))) return planError("items");
		  if (!unique(plan.constraintEvidence.map((value) => String(value.constraintIndex)))) return planError("constraintEvidence");
		  for (const [index, evidence] of plan.constraintEvidence.entries()) {
		    if (evidence.constraintIndex >= policy.body.runnerConstraints.length) return planError(`constraintEvidence[${index}].constraintIndex`);
		    if (!evidence.sourceRefs.length) return planError(`constraintEvidence[${index}].sourceRefs`, "needs-evidence");
		  }
		  if (policy.body.runnerConstraints.some((_, i) => !plan.constraintEvidence.some((value) => value.constraintIndex === i))) return planError("constraintEvidence", "needs-evidence");
		  for (const dependency of plan.dependencies) {
		    if (!policy.body.dependencyGrants.some((value) => canonicalDigest(value) === canonicalDigest(dependency.grant))) return planError("dependencies", "needs-approval");
		  }
		  for (const [itemIndex, item] of plan.items.entries()) {
		    if (!item.targetIds.length || !unique(item.targetIds) || !item.obligationIds.length || !unique(item.obligationIds)) return planError("items");
		    if (!item.sourceRefs.length || !item.expectedAssertions.length || !item.evidenceRequirements.length) return planError("items", "needs-evidence");
		    if (item.method === "automated" && (!item.runner || !item.argv.length)) return planError("items");
		    if (item.verificationType !== void 0 && item.method !== "automated") return planError(`items[${itemIndex}].verificationType`);
		    if ((item.repoIndex ?? 0) >= approvedRepoBindings(policy.body).length) return planError("items[" + itemIndex + "].repoIndex");
		    const repos = approvedRepoBindings(policy.body).map((binding) => binding.repoDir);
		    for (const [index, ref] of item.sourceRefs.entries()) {
		      const issue = executionSourceIssue(ref, repos, item.repoIndex ?? 0);
		      if (issue) return {
		        ok: false,
		        kind: "correctable",
		        code: "invalid-plan",
		        paths: ["items[" + itemIndex + "].sourceRefs[" + index + "]"],
		        evidenceRefs: [],
		        nextAction: issue + ": use an unambiguous relative path inside repoIndex=" + (item.repoIndex ?? 0)
		      };
		    }
		    if (item.argv.some((arg) => /\{testFiles?\}/.test(arg) && arg !== "{testFile}" && arg !== "{testFiles}")) return planError("items.argv");
		    if (item.selection.kind === "files" && (!item.selection.values.length || item.selection.values.some((value) => !file(value)))) return planError(`items[${itemIndex}].selection`);
		    if (item.selection.values.some((value) => !relative(value))) return planError(`items[${itemIndex}].selection`);
		    for (const [targetIndex, targetId] of item.targetIds.entries()) {
		      if (!policy.body.verificationRequirements.some((value) => value.targetId === targetId && value.layer === item.layer && value.method === item.method && value.gapId === item.gapId)) {
		        const allowed = policy.body.verificationRequirements.map((value) => value.targetId);
		        const forTarget = policy.body.verificationRequirements.filter((value) => value.targetId === targetId);
		        const mismatch = forTarget.length === 0 ? `targetIds[${targetIndex}]` : !forTarget.some((value) => value.layer === item.layer) ? "layer" : !forTarget.some((value) => value.layer === item.layer && value.method === item.method) ? "method" : "gapId";
		        return {
		          ok: false,
		          kind: "correctable",
		          code: "invalid-plan",
		          paths: [`items[${itemIndex}].${mismatch}`],
		          evidenceRefs: [],
		          nextAction: `Use an approved target and its required layer/method/gap. Approved targets: ${[...new Set(allowed)].join(", ").slice(0, 500)}`
		        };
		      }
		    }
		  }
		  for (const requirement of policy.body.verificationRequirements) {
		    if (!plan.items.some((item) => item.targetIds.includes(requirement.targetId) && item.layer === requirement.layer && item.method === requirement.method && item.gapId === requirement.gapId)) return planError("items");
		  }
		  for (const path of policy.body.exactFiles) {
		    if (!plan.items.some((item) => item.selection.kind === "files" && item.selection.values.includes(path))) return planError("items.selection");
		  }
		  return verificationScopeIssue(plan, policy.body) ?? { ok: true, value: plan };
		}
		function verificationScopeIssue(plan, policy) {
		  const used = /* @__PURE__ */ new Set();
		  const usedObligations = /* @__PURE__ */ new Set();
		  for (const [index, requirement] of policy.verificationRequirements.entries()) {
		    const scope = requirement.scope;
		    if (!scope) continue;
		    const matched = plan.items.filter((item2) => item2.targetIds.includes(requirement.targetId) && item2.layer === requirement.layer && item2.method === requirement.method && matchesVerificationScope(item2, scope, policy));
		    const item = matched[0];
		    if (matched.length !== 1 || !item || used.has(item.id) || usedObligations.has(item.obligationIds[0]) || plan.items.some((other) => other.id !== item.id && other.obligationIds.includes(item.obligationIds[0]))) {
		      return {
		        ok: false,
		        kind: "correctable",
		        code: "verification-scope-mismatch",
		        paths: [`policy.verificationRequirements[${index}].scope`],
		        evidenceRefs: [],
		        nextAction: "Bind the approved repository, directory and targets to a dedicated plan item. Request an approved scope change if the targets must change."
		      };
		    }
		    used.add(item.id);
		    usedObligations.add(item.obligationIds[0]);
		  }
		  if (policy.verificationRequirements.some((requirement) => requirement.scope)) {
		    const extra = plan.items.find((item) => item.method === "automated" && !used.has(item.id) && item.targetIds.some((target) => policy.verificationRequirements.some((requirement) => requirement.scope && requirement.targetId === target && requirement.layer === item.layer && requirement.method === item.method)));
		    if (extra) return {
		      ok: false,
		      kind: "correctable",
		      code: "verification-scope-mismatch",
		      paths: [`items.${extra.id}.argv`],
		      evidenceRefs: [],
		      nextAction: "Use only the bound scope and methods for the affected target. Submit a scope amendment if another check is required."
		    };
		  }
		  return null;
		}
		function matchesVerificationScope(item, scope, policy) {
		  if ((item.repoIndex ?? 0) !== scope.repoIndex || item.cwd !== scope.cwd || item.targetIds.length !== 1 || item.obligationIds.length !== 1) return false;
		  if (scope.kind === "repository") {
		    const supportedTest = canonicalDigest(item.argv) === canonicalDigest(["vitest", "run"]) && item.runner === "vitest" || canonicalDigest(item.argv) === canonicalDigest(["go", "test", "-json", "./..."]) && item.runner === "go";
		    return item.verificationType === "test" && supportedTest && hasBoundArgv(item, [policy.runnerConstraints[scope.constraintIndex]]);
		  }
		  if (item.verificationType !== "test") return false;
		  if (scope.kind === "go-packages") {
		    return item.runner === "go" && item.selection.kind === "files" && item.selection.values.includes(scope.cwd === "." ? "go.mod" : scope.cwd + "/go.mod") && canonicalDigest(item.argv) === canonicalDigest(["go", "test", "-json", ...scope.packages]);
		  }
		  const targets = scope.files.map((path) => scope.cwd === "." ? path : path.startsWith(scope.cwd + "/") ? path.slice(scope.cwd.length + 1) : "");
		  return targets.every((path) => path && !path.startsWith("-")) && item.runner === "vitest" && item.selection.kind === "files" && scope.files.every((path) => item.selection.values.includes(path)) && canonicalDigest(item.argv) === canonicalDigest(["vitest", "run", ...targets]);
		}
		function verifiedItemScope(item, policy) {
		  return policy.verificationRequirements.find((requirement) => requirement.scope && item.targetIds.includes(requirement.targetId) && requirement.layer === item.layer && requirement.method === item.method && matchesVerificationScope(item, requirement.scope, policy))?.scope;
		}
		function scopeNotice(assessment) {
		  if (assessment?.producer !== "system-adapter") return null;
		  return / Outside-scope assertion failures for final summary: (.*)\.$/.exec(assessment.explanation)?.[1] ?? null;
		}
		function acceptedVerificationExit(run, assessment, item, policy) {
		  if (run.process.exitCode === 0) return true;
		  const scope = verifiedItemScope(item, policy);
		  return scope?.kind === "files" && run.process.exitCode === 1 && assessment.category === "satisfied" && assessment.producer === "system-adapter" && (assessment.caseCount ?? 0) > 0 && canonicalDigest(assessment.observedFiles) === canonicalDigest(scope.files) && scopeNotice(assessment) !== null;
		}
		var sameRef = (left, right) => left.id === right.id && left.revision === right.revision && left.digest === right.digest;
		function resolveContract(index, chainId) {
		  const active = index.active.get(chainId);
		  if (!active) return planError("active", "needs-evidence");
		  const policy = [...index.policies.values()].find((value) => sameRef(value.ref, active.policyRef));
		  if (!policy || !refShape(policy.ref) || canonicalDigest(policy.body) !== policy.ref.digest) return planError("policyRef", "needs-evidence");
		  if (!validatePolicy(policy.body).ok) return planError("policy");
		  const approved = policy.sourceRefs.some((id) => {
		    const receipt = index.approvals.get(id);
		    if (receipt && receipt.id === id && index.consumedApprovals.get(id) === canonicalDigest(receipt) && receipt.source === "userQuestions" && receipt.decision === "approved" && receipt.candidateDigest === policy.ref.digest && receipt.context.kind === "planning" && receipt.context.repoDir === policy.body.repo.repoDir) return true;
		    const chatEvidence = index.policyApprovals.get(id);
		    return !!chatEvidence && chatEvidence.approval.id === id && canonicalDigest(chatEvidence.policy.ref) === canonicalDigest(policy.ref) && canonicalDigest(chatEvidence.policy.body) === canonicalDigest(policy.body) && chatEvidence.approval.candidateDigest === policy.ref.digest && chatEvidence.approval.context.kind === "planning" && chatEvidence.approval.context.repoDir === policy.body.repo.repoDir && chatEvidence.approval.source === "userMessage" && chatEvidence.approval.decision === "approved";
		  });
		  const revisionApproved = [...index.revisionApprovals.values()].some((binding) => {
		    if (binding.chainId !== chainId || !active.planRef || !sameRef(binding.newPolicyRef, active.policyRef) || !sameRef(binding.newPlanRef, active.planRef)) return false;
		    const receipt = index.approvals.get(binding.approvalId);
		    return refShape(binding.candidateRef) && !!receipt && receipt.id === binding.approvalId && index.consumedApprovals.get(receipt.id) === canonicalDigest(receipt) && receipt.source === "userQuestions" && receipt.decision === "approved" && receipt.context.kind === "amendment" && receipt.context.chainId === chainId && receipt.candidateDigest === binding.candidateRef.digest;
		  });
		  if (!approved && !revisionApproved) return planError("policy.sourceRefs", "needs-evidence");
		  if (active.planRef === null) return { ok: true, value: { chainId, policy, plan: null } };
		  const plan = [...index.plans.values()].find((value) => sameRef(value.ref, active.planRef));
		  if (!plan || !refShape(plan.ref) || canonicalDigest(plan.body) !== plan.ref.digest) return planError("planRef", "needs-evidence");
		  const validation = validatePlan(plan.body, policy);
		  if (!validation.ok) return validation;
		  return { ok: true, value: { chainId, policy, plan } };
		}
		function approvedRepoBindings(body) {
		  return [body.repo, ...body.additionalRepos ?? []];
		}
		function resolveApprovedRepoBindings(state, chainId) {
		  const active = state.contracts?.active.get(chainId);
		  if (!active) return [];
		  const policy = state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
		  return policy ? approvedRepoBindings(policy.body) : [];
		}
		function matchesApprovedRepoBaseline(body, repoDir, baseSha) {
		  return body !== void 0 && approvedRepoBindings(body).some((binding) => binding.repoDir === repoDir && binding.baselineSha === baseSha);
		}
		function hasBoundArgv(item, constraints) {
		  const prefix = "runner=" + item.runner + "; source=";
		  const suffix = "; command=" + JSON.stringify(item.argv);
		  return constraints.some((rule) => rule.startsWith(prefix) && rule.endsWith(suffix) && rule.length > prefix.length + suffix.length);
		}
		var PT_RISK_KEYS = [
		  "security-data",
		  "shared-contract",
		  "state-concurrency",
		  "runtime-impact",
		  "unit-coupling",
		  "verification"
		];
		var riskItemShape = shape({
		  key: (value) => typeof value === "string" && PT_RISK_KEYS.includes(value),
		  status: (value) => value === "hit" || value === "clear" || value === "unknown",
		  materialUnknown: bool,
		  basisRefs: list((value) => typeof value === "string"),
		  reason: text
		});
		var lowRiskShape = shape({
		  goalClear: bool,
		  localized: bool,
		  noSharedImpact: bool,
		  verificationSufficient: bool,
		  noImportantUnknown: bool,
		  reason: text
		});
		var riskInputShape = shape({
		  policyRef: refShape,
		  planRef: refShape,
		  items: list(riskItemShape),
		  lowRisk: lowRiskShape
		});

		// src/domain/project-method.ts
		function safeRelativeJsonPath(path) {
		  if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
		  if (/^[a-zA-Z]:/.test(path)) return false;
		  if (path.includes("#") || !path.endsWith(".json")) return false;
		  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
		}
		function parseProjectMethodSourceRef(value) {
		  if (typeof value !== "string" || value.trim() !== value) return null;
		  const script = /^(.+)#scripts\.([A-Za-z0-9:_-]+)$/.exec(value);
		  if (script) {
		    if (script[1] !== "package.json" || !/(^|:)test($|:)/i.test(script[2])) return null;
		    return { path: script[1], anchor: "scripts." + script[2], kind: "script", name: script[2] };
		  }
		  const method2 = /^(.+)#methods\.([A-Za-z0-9:_-]+)$/.exec(value);
		  if (!method2) return null;
		  const path = method2[1];
		  if (!safeRelativeJsonPath(path)) return null;
		  return { path, anchor: "methods." + method2[2], kind: "method", name: method2[2] };
		}
		function validProjectMethodSourceRef(value) {
		  return parseProjectMethodSourceRef(value) !== null;
		}

		// src/domain/contract-projection.ts
		function emptyContractIndex() {
		  return { revisionRequests: /* @__PURE__ */ new Map(), planProposals: /* @__PURE__ */ new Map(), planAdoptions: /* @__PURE__ */ new Map(), revisionApprovals: /* @__PURE__ */ new Map(), policies: /* @__PURE__ */ new Map(), plans: /* @__PURE__ */ new Map(), approvals: /* @__PURE__ */ new Map(), policyApprovals: /* @__PURE__ */ new Map(), active: /* @__PURE__ */ new Map(), runs: /* @__PURE__ */ new Map(), assessments: /* @__PURE__ */ new Map(), docsVerifications: /* @__PURE__ */ new Map(), consumedApprovals: /* @__PURE__ */ new Map(), failureLedger: /* @__PURE__ */ new Map(), budgetLimits: /* @__PURE__ */ new Map(), obligationBindings: /* @__PURE__ */ new Map(), revisionCandidates: /* @__PURE__ */ new Map(), recoveries: /* @__PURE__ */ new Map(), reviews: /* @__PURE__ */ new Map(), publications: /* @__PURE__ */ new Map(), pendingRuns: /* @__PURE__ */ new Map(), pendingPublications: /* @__PURE__ */ new Map(), technicalRecoveries: /* @__PURE__ */ new Map() };
		}
		function copyIndex(index) {
		  return {
		    ...index,
		    revisionRequests: new Map(index.revisionRequests),
		    planProposals: new Map(index.planProposals),
		    planAdoptions: new Map(index.planAdoptions),
		    revisionApprovals: new Map(index.revisionApprovals),
		    policies: new Map(index.policies),
		    plans: new Map(index.plans),
		    approvals: new Map(index.approvals),
		    policyApprovals: new Map(index.policyApprovals),
		    active: new Map(index.active),
		    runs: new Map(index.runs),
		    assessments: new Map(index.assessments),
		    docsVerifications: new Map(index.docsVerifications),
		    consumedApprovals: new Map(index.consumedApprovals),
		    failureLedger: new Map(index.failureLedger),
		    budgetLimits: new Map(index.budgetLimits),
		    obligationBindings: new Map(index.obligationBindings),
		    revisionCandidates: new Map(index.revisionCandidates),
		    recoveries: new Map(index.recoveries),
		    reviews: new Map(index.reviews),
		    publications: new Map(index.publications),
		    pendingRuns: new Map(index.pendingRuns),
		    pendingPublications: new Map(index.pendingPublications),
		    technicalRecoveries: new Map(index.technicalRecoveries)
		  };
		}
		function exact(value, keys) {
		  if (Object.keys(value).sort().join(",") !== keys.split(",").sort().join(",")) throw new Error("Unexpected contract fields");
		}
		function requireValid(valid) {
		  if (!valid) throw new Error("Invalid contract event");
		}
		function consumedApprovalMatches(index, id, receipt = index.approvals.get(id)) {
		  return !!receipt && receipt.id === id && index.consumedApprovals.get(id) === canonicalDigest(receipt);
		}
		function applyContractEvent(index, event, historicalDebit = false) {
		  canonicalDigest(event);
		  if (event.type === "contract/docs-verified") {
		    exact(event, "type,chainId,verification");
		    const verification = event.verification;
		    exact(verification, "id,chainId,taskId,sessionId,policyRef,planRef,itemId,category,changedFiles,approvedFiles,expectedAssertions,commitHash,baseSha,evidenceRefs,explanation");
		    const text2 = (value) => typeof value === "string" && value.trim().length > 0;
		    requireValid([
		      verification.id,
		      verification.chainId,
		      verification.taskId,
		      verification.sessionId,
		      verification.itemId,
		      verification.commitHash,
		      verification.baseSha,
		      verification.explanation
		    ].every(text2));
		    requireValid(event.chainId === verification.chainId);
		    requireValid(["satisfied", "scope-violation", "unverifiable"].includes(verification.category));
		    requireValid(verification.changedFiles.every(text2) && verification.approvedFiles.every(text2));
		    requireValid(verification.expectedAssertions.every(text2));
		    requireValid(verification.evidenceRefs.every(text2) && new Set(verification.evidenceRefs).size === verification.evidenceRefs.length);
		    const active = index.active.get(event.chainId);
		    requireValid(!!active && canonicalDigest(active.policyRef) === canonicalDigest(verification.policyRef) && canonicalDigest(active.planRef) === canonicalDigest(verification.planRef));
		    const plan = index.plans.get(`${verification.planRef.id}:${verification.planRef.revision}`);
		    const item = plan?.body.items.find((value) => value.id === verification.itemId);
		    requireValid(!!plan && !!item && item.method === "docs-only" && canonicalDigest(plan.body.policyRef) === canonicalDigest(verification.policyRef));
		    const prior = index.docsVerifications.get(verification.id);
		    if (prior) {
		      requireValid(canonicalDigest(prior) === canonicalDigest(verification));
		      return copyIndex(index);
		    }
		    const next2 = copyIndex(index);
		    next2.docsVerifications.set(verification.id, structuredClone(verification));
		    return next2;
		  }
		  if (event.type === "contract/run-assessed") {
		    exact(event, "type,chainId,assessment");
		    const a = event.assessment;
		    exact(a, "id,runId,category,producer,failureObligationIds,authorTaskId,authorSessionId,caseCount,observedFiles,evidenceRefs,explanation");
		    const text2 = (value) => typeof value === "string" && value.trim().length > 0;
		    const strings2 = (value) => Array.isArray(value) && value.every(text2);
		    requireValid([event.chainId, a.id, a.runId, a.authorSessionId, a.explanation].every(text2));
		    requireValid(typeof a.category === "string" && ["satisfied", "command-completed", "true-test-failure", "expected-red", "infrastructure", "zero-tests", "stale", "unknown"].includes(a.category));
		    requireValid(typeof a.producer === "string" && ["system-adapter", "agent-analysis"].includes(a.producer));
		    requireValid(a.authorTaskId === null || text2(a.authorTaskId));
		    requireValid(a.producer !== "system-adapter" || a.authorTaskId === null);
		    requireValid(a.producer !== "agent-analysis" || text2(a.authorTaskId));
		    requireValid(a.caseCount === null || Number.isSafeInteger(a.caseCount) && a.caseCount >= 0);
		    requireValid(a.observedFiles === null || strings2(a.observedFiles));
		    requireValid(strings2(a.failureObligationIds) && new Set(a.failureObligationIds).size === a.failureObligationIds.length && Array.isArray(a.evidenceRefs));
		    for (const evidence of a.evidenceRefs) {
		      exact(evidence, "id,artifact");
		      exact(evidence.artifact, "path,sha256,mediaType,complete");
		      requireValid(text2(evidence.id) && text2(evidence.artifact.path) && text2(evidence.artifact.mediaType) && typeof evidence.artifact.sha256 === "string" && /^[a-f0-9]{64}$/.test(evidence.artifact.sha256) && typeof evidence.artifact.complete === "boolean");
		    }
		    const run = index.runs.get(a.runId);
		    requireValid(!!run && run.chainId === event.chainId);
		    const scopedPolicy = index.policies.get(`${run.policyRef.id}:${run.policyRef.revision}`);
		    const scopedItem = index.plans.get(`${run.planRef.id}:${run.planRef.revision}`)?.body.items.find((value) => value.id === run.itemId);
		    if (a.category === "satisfied" && scopedPolicy && scopedItem && verifiedItemScope(scopedItem, scopedPolicy.body)) {
		      requireValid(a.producer === "system-adapter" && a.authorSessionId === run.sessionId && (a.caseCount ?? 0) > 0 && acceptedVerificationExit(run, a, scopedItem, scopedPolicy.body) && run.process.signal === null && !run.process.timedOut && !run.process.aborted && run.process.infrastructureError === null && run.stdout.complete && run.stderr.complete && run.before.inputCoverage === "complete" && canonicalDigest(run.before) === canonicalDigest(run.after));
		    }
		    if (a.category === "command-completed") {
		      const item = index.plans.get(`${run.planRef.id}:${run.planRef.revision}`)?.body.items.find((value) => value.id === run.itemId);
		      requireValid(item?.verificationType !== "test" && run.origin !== "red-capture" && run.process.exitCode === 0 && run.process.signal === null && !run.process.timedOut && !run.process.aborted && run.process.infrastructureError === null && run.stdout.complete && run.stderr.complete && a.producer === "system-adapter" && a.caseCount === null && run.before.inputCoverage === "complete" && run.after.inputCoverage === "complete" && canonicalDigest(run.before) === canonicalDigest(run.after));
		    }
		    if (a.category === "true-test-failure") {
		      requireValid((run.origin === "d-gate" || run.origin === "dt-recheck") && a.evidenceRefs.length > 0);
		      const binding = index.obligationBindings.get(`${event.chainId}:${run.planRef.id}:${run.planRef.revision}:${run.itemId}`);
		      requireValid(a.failureObligationIds.length > 0 && a.failureObligationIds.every((id) => run.obligationIds.includes(id) && !!binding?.obligationIds.includes(id)));
		    } else requireValid(a.failureObligationIds.length === 0);
		    const prior = index.assessments.get(a.id);
		    if (prior) {
		      requireValid(canonicalDigest(prior) === canonicalDigest(a));
		      return copyIndex(index);
		    }
		    const next2 = copyIndex(index);
		    next2.assessments.set(a.id, structuredClone(a));
		    return next2;
		  }
		  if (event.type === "contract/failure-ledger-recorded") {
		    exact(event, "type,chainId,entry");
		    const entry = event.entry;
		    exact(entry, "id,chainId,obligationId,runId,action,debitId,assessmentId,basisRefs,correctionApprovalId");
		    const text2 = (value) => typeof value === "string" && value.trim().length > 0;
		    const strings2 = (value) => Array.isArray(value) && value.every(text2);
		    requireValid([event.chainId, entry.id, entry.chainId, entry.obligationId, entry.runId, entry.assessmentId].every(text2));
		    requireValid(event.chainId === entry.chainId && (entry.action === "debit" || entry.action === "void"));
		    requireValid(Array.isArray(entry.basisRefs) && entry.basisRefs.length > 0 && strings2(entry.basisRefs) && new Set(entry.basisRefs).size === entry.basisRefs.length);
		    requireValid(entry.correctionApprovalId === null || text2(entry.correctionApprovalId));
		    const prior = index.failureLedger.get(entry.id);
		    if (prior) {
		      requireValid(canonicalDigest(prior) === canonicalDigest(entry));
		      return copyIndex(index);
		    }
		    if (entry.action === "debit") {
		      requireValid(entry.debitId === null && entry.correctionApprovalId === null);
		      const run = index.runs.get(entry.runId);
		      const assessment = index.assessments.get(entry.assessmentId);
		      requireValid(!!run && run.id === entry.runId && run.chainId === event.chainId && run.origin === "d-gate");
		      requireValid(run.process.exitCode !== null && run.process.exitCode !== 0 && run.process.signal === null && !run.process.timedOut && !run.process.aborted && run.process.infrastructureError === null);
		      requireValid(canonicalDigest(run.before) === canonicalDigest(run.after) && run.before.inputCoverage === "complete" && run.before.inputs.every((input) => input.complete));
		      const active = index.active.get(event.chainId);
		      requireValid(historicalDebit || !!active && canonicalDigest(active.policyRef) === canonicalDigest(run.policyRef) && canonicalDigest(active.planRef) === canonicalDigest(run.planRef));
		      const plan = index.plans.get(`${run.planRef.id}:${run.planRef.revision}`);
		      const item = plan?.body.items.find((value) => value.id === run.itemId);
		      requireValid(!!plan && canonicalDigest(plan.ref) === canonicalDigest(run.planRef) && canonicalDigest(plan.body.policyRef) === canonicalDigest(run.policyRef));
		      requireValid(!!item && item.method === "automated" && canonicalDigest(item.obligationIds) === canonicalDigest(run.obligationIds));
		      requireValid(!!assessment && assessment.id === entry.assessmentId && assessment.runId === run.id && assessment.category === "true-test-failure" && assessment.caseCount !== 0);
		      requireValid(assessment.failureObligationIds.length > 0 && new Set(assessment.failureObligationIds).size === assessment.failureObligationIds.length);
		      const binding = index.obligationBindings.get(`${event.chainId}:${run.planRef.id}:${run.planRef.revision}:${run.itemId}`);
		      requireValid(!!binding && binding.itemId === run.itemId && binding.basisRefs.length > 0 && binding.basisRefs.every(text2));
		      requireValid(assessment.failureObligationIds.every((id) => run.obligationIds.includes(id) && binding.obligationIds.includes(id)));
		      requireValid(run.obligationIds.includes(entry.obligationId) && assessment.failureObligationIds.includes(entry.obligationId));
		      requireValid(assessment.evidenceRefs.length > 0);
		      requireValid(new Set(assessment.evidenceRefs.map((value) => value.id)).size === assessment.evidenceRefs.length);
		      const evidenceById = new Map(assessment.evidenceRefs.map((value) => [value.id, value]));
		      requireValid(entry.basisRefs.every((ref) => evidenceById.get(ref)?.artifact.complete === true));
		      const limit = index.budgetLimits.get(`${event.chainId}:${entry.obligationId}`);
		      requireValid(Number.isSafeInteger(limit) && limit > 0);
		      requireValid(![...index.failureLedger.values()].some((value) => value.action === "debit" && value.chainId === event.chainId && value.obligationId === entry.obligationId && value.runId === run.id));
		      const next3 = copyIndex(index);
		      next3.failureLedger.set(entry.id, structuredClone(entry));
		      return next3;
		    }
		    requireValid(entry.debitId !== null && text2(entry.debitId));
		    const debit = index.failureLedger.get(entry.debitId);
		    requireValid(!!debit && debit.id === entry.debitId && debit.action === "debit" && debit.debitId === null);
		    requireValid(debit.chainId === event.chainId && debit.obligationId === entry.obligationId);
		    requireValid(![...index.failureLedger.values()].some((value) => value.action === "void" && value.debitId === entry.debitId));
		    if (entry.correctionApprovalId !== null) {
		      const approval2 = index.approvals.get(entry.correctionApprovalId);
		      requireValid(!!approval2 && approval2.id === entry.correctionApprovalId && consumedApprovalMatches(index, approval2.id, approval2));
		      requireValid(approval2.decision === "approved" && approval2.source === "userQuestions");
		      if (approval2.context.kind !== "budget-correction") throw new Error("Invalid budget-correction context");
		      requireValid(approval2.context.chainId === event.chainId && approval2.context.obligationId === entry.obligationId && approval2.context.debitIds.includes(entry.debitId));
		    }
		    const next2 = copyIndex(index);
		    next2.failureLedger.set(entry.id, structuredClone(entry));
		    return next2;
		  }
		  if (event.type === "contract/run-recorded" || event.type === "contract/run-reconciled") {
		    const reconciled = event.type === "contract/run-reconciled";
		    exact(event, "type,chainId,run" + (reconciled ? ",reconciliation" : ""));
		    const run = event.run;
		    exact(run, "id,requestId,chainId,taskId,sessionId,policyRef,planRef,itemId,obligationIds,origin,argv,cwd,before,after,startedAt,endedAt,process,stdout,stderr");
		    const text2 = (value) => typeof value === "string" && value.trim().length > 0;
		    const same = (a, b) => canonicalDigest(a) === canonicalDigest(b);
		    requireValid([run.id, run.requestId, run.chainId, run.taskId, run.sessionId].every(text2) && event.chainId === run.chainId);
		    const prior = index.runs.get(run.id);
		    if (prior) {
		      requireValid(same(prior, run));
		      return copyIndex(index);
		    }
		    requireValid(![...index.runs.values()].some((value) => value.requestId === run.requestId));
		    const pending = index.pendingRuns.get(run.requestId);
		    requireValid(!!pending && (reconciled ? pending.state === "interrupted" : pending.state === "running"));
		    const resolved = pending.request;
		    const request = resolved.request;
		    requireValid(run.chainId === request.chainId && run.taskId === request.taskId && run.itemId === request.itemId && run.origin === request.origin);
		    requireValid(same(run.policyRef, request.expectedPolicyRef) && same(run.planRef, request.expectedPlanRef) && same(run.argv, resolved.argv) && run.cwd === resolved.cwd && same(run.before, pending.before));
		    const plan = [...index.plans.values()].find((value) => same(value.ref, run.planRef));
		    const item = plan?.body.items.find((value) => value.id === run.itemId);
		    requireValid(!!item && same(run.obligationIds, item.obligationIds));
		    const after = run.after;
		    exact(after, "repo,worktreeDir,branch,headSha,inputDigest,inputs,inputCoverage");
		    requireValid(same(after.repo, run.before.repo) && after.worktreeDir === run.before.worktreeDir && after.branch === run.before.branch);
		    requireValid((after.headSha === null || text2(after.headSha)) && typeof after.inputDigest === "string" && /^[a-f0-9]{64}$/.test(after.inputDigest) && ["complete", "partial"].includes(after.inputCoverage) && Array.isArray(after.inputs));
		    for (const artifact of [run.stdout, run.stderr, ...after.inputs]) {
		      exact(artifact, "path,sha256,mediaType,complete");
		      requireValid(text2(artifact.path) && text2(artifact.mediaType) && typeof artifact.sha256 === "string" && /^[a-f0-9]{64}$/.test(artifact.sha256) && typeof artifact.complete === "boolean");
		    }
		    requireValid(Number.isFinite(run.startedAt) && run.startedAt >= pending.requestedAt && Number.isFinite(run.endedAt) && run.endedAt >= run.startedAt);
		    exact(run.process, "exitCode,signal,timedOut,aborted,infrastructureError");
		    requireValid((run.process.exitCode === null || Number.isSafeInteger(run.process.exitCode)) && [run.process.signal, run.process.infrastructureError].every((value) => value === null || text2(value)) && typeof run.process.timedOut === "boolean" && typeof run.process.aborted === "boolean");
		    if (reconciled) {
		      const reconciliation = event.reconciliation;
		      exact(reconciliation, "requestId,runtimeIdentity,windowIds,runId,source,evidence,observedAt");
		      requireValid(reconciliation.requestId === run.requestId && reconciliation.runId === run.id);
		      requireValid((reconciliation.source === "host-result" || reconciliation.source === "host-observation-lost") && Number.isSafeInteger(reconciliation.observedAt) && reconciliation.observedAt >= run.startedAt && reconciliation.observedAt <= run.endedAt + 5);
		      requireValid(reconciliation.runtimeIdentity.target.kind === "task");
		      requireValid(Array.isArray(reconciliation.windowIds) && (run.origin === "dt-recheck" ? reconciliation.windowIds.length === 0 : reconciliation.windowIds.length > 0) && reconciliation.windowIds.every((id) => text2(id)));
		      requireValid(Array.isArray(reconciliation.evidence) && reconciliation.evidence.length === 2 && new Set(reconciliation.evidence.map((evidence) => evidence.id)).size === 2 && reconciliation.evidence.every((evidence) => {
		        exact(evidence, "id,kind,artifact");
		        return ["stdout", "stderr"].includes(evidence.kind) && same(evidence.artifact, evidence.kind === "stdout" ? run.stdout : run.stderr);
		      }));
		    }
		    const next2 = copyIndex(index);
		    next2.runs.set(run.id, structuredClone(run));
		    return next2;
		  }
		  if (event.type === "contract/run-requested" || event.type === "contract/run-checkpoint") {
		    const checkpoint = event.type === "contract/run-checkpoint";
		    exact(event, checkpoint ? "type,chainId,pending" : "type,chainId,request,before,requestedAt,effectiveTimeoutMs");
		    const pending = event.type === "contract/run-checkpoint" ? event.pending : { request: event.request, before: event.before, requestedAt: event.requestedAt, effectiveTimeoutMs: event.effectiveTimeoutMs, state: "requested" };
		    exact(pending, "request,before,requestedAt,effectiveTimeoutMs,state");
		    const resolved = pending.request;
		    const request = resolved.request;
		    const text2 = (value) => typeof value === "string" && value.trim().length > 0;
		    const digest3 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
		    const strings2 = (value) => Array.isArray(value) && value.every(text2);
		    exact(resolved, Object.hasOwn(resolved, "runner") ? "request,argv,cwd,command,sourceArtifacts,selectedFiles,environmentRef,runner" : "request,argv,cwd,command,sourceArtifacts,selectedFiles,environmentRef");
		    if (Object.hasOwn(resolved, "runner")) requireValid(text2(resolved.runner) && Object.hasOwn(request, "methodSourceRef"));
		    exact(request, Object.hasOwn(request, "methodSourceRef") ? "requestId,chainId,taskId,itemId,origin,expectedPolicyRef,expectedPlanRef,selectedFiles,methodSourceRef" : "requestId,chainId,taskId,itemId,origin,expectedPolicyRef,expectedPlanRef,selectedFiles");
		    requireValid([request.requestId, request.chainId, request.taskId, request.itemId, resolved.cwd, resolved.command].every(text2));
		    requireValid(event.chainId === request.chainId && ["d-gate", "red-capture", "dt-recheck"].includes(request.origin));
		    if (Object.hasOwn(request, "methodSourceRef")) {
		      requireValid(validProjectMethodSourceRef(request.methodSourceRef));
		    }
		    for (const ref of [request.expectedPolicyRef, request.expectedPlanRef]) {
		      exact(ref, "id,revision,digest");
		      requireValid(text2(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest3(ref.digest));
		    }
		    requireValid(strings2(resolved.argv) && resolved.argv.length > 0 && strings2(resolved.selectedFiles) && strings2(request.selectedFiles));
		    requireValid(Array.isArray(resolved.sourceArtifacts) && Array.isArray(pending.before.inputs));
		    for (const artifact of [...resolved.sourceArtifacts, resolved.environmentRef, ...pending.before.inputs]) {
		      exact(artifact, "path,sha256,mediaType,complete");
		      requireValid(text2(artifact.path) && text2(artifact.mediaType) && digest3(artifact.sha256) && typeof artifact.complete === "boolean");
		    }
		    const before = pending.before;
		    exact(before, "repo,worktreeDir,branch,headSha,inputDigest,inputs,inputCoverage");
		    exact(before.repo, [
		      "repoDir",
		      "commonGitDir",
		      "baselineSha",
		      "targetBranch",
		      ...["baseBranch", "mergeTarget", "executionDir", "executionMode", "worktreeName"].filter((key2) => Object.hasOwn(before.repo, key2))
		    ].join(","));
		    requireValid([before.worktreeDir, before.branch, before.repo.repoDir, before.repo.targetBranch].every(text2) && digest3(before.inputDigest));
		    requireValid([before.headSha, before.repo.commonGitDir, before.repo.baselineSha].every((value) => value === null || text2(value)) && ["complete", "partial"].includes(before.inputCoverage));
		    requireValid(Number.isFinite(pending.requestedAt) && pending.requestedAt >= 0 && Number.isSafeInteger(pending.effectiveTimeoutMs) && pending.effectiveTimeoutMs > 0);
		    requireValid(["requested", "running", "interrupted"].includes(pending.state));
		    const prior = index.pendingRuns.get(request.requestId);
		    if (prior) {
		      requireValid(canonicalDigest({ ...prior, state: "requested" }) === canonicalDigest({ ...pending, state: "requested" }));
		      if (!checkpoint || prior.state === pending.state) return copyIndex(index);
		      requireValid(![...index.runs.values()].some((run) => run.requestId === request.requestId));
		      requireValid(prior.state === "requested" && ["running", "interrupted"].includes(pending.state) || prior.state === "running" && pending.state === "interrupted");
		    } else {
		      requireValid(!checkpoint);
		      const active = index.active.get(event.chainId);
		      requireValid(!!active && canonicalDigest(active.policyRef) === canonicalDigest(request.expectedPolicyRef) && canonicalDigest(active.planRef) === canonicalDigest(request.expectedPlanRef));
		      const policy2 = [...index.policies.values()].find((value) => canonicalDigest(value.ref) === canonicalDigest(request.expectedPolicyRef));
		      const plan = [...index.plans.values()].find((value) => canonicalDigest(value.ref) === canonicalDigest(request.expectedPlanRef));
		      const requestedItem = plan?.body.items.find((item) => item.id === request.itemId);
		      const expectedRepo = policy2 ? approvedRepoBindings(policy2.body)[requestedItem?.repoIndex ?? 0] : void 0;
		      requireValid(!!policy2 && !!plan && !!requestedItem && requestedItem.method === "automated" && !!expectedRepo && canonicalDigest(expectedRepo) === canonicalDigest(before.repo) && canonicalDigest(plan.body.policyRef) === canonicalDigest(policy2.ref));
		      if (Object.hasOwn(request, "methodSourceRef")) {
		        requireValid(policy2.sourceRefs.includes(request.methodSourceRef) && policy2.body.runnerConstraints.some((_, index2) => policy2.body.runnerConstraintKinds?.[index2] === "project-recommendation"));
		      }
		    }
		    const next2 = copyIndex(index);
		    next2.pendingRuns.set(request.requestId, structuredClone(pending));
		    return next2;
		  }
		  if (event.type === "contract/revision-requested") {
		    exact(event, "type,chainId,taskId,candidate,oldRefs,codeDigest");
		    const candidate = event.candidate;
		    exact(candidate, "id,ref,artifact,requestingTaskId,policyRef,planRef,codeDigest");
		    exact(event.oldRefs, "policyRef,planRef");
		    const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
		    const digest3 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
		    for (const ref of [candidate.ref, candidate.policyRef, candidate.planRef, event.oldRefs.policyRef, event.oldRefs.planRef]) {
		      exact(ref, "id,revision,digest");
		      requireValid(nonempty(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest3(ref.digest));
		    }
		    exact(candidate.artifact, "path,sha256,mediaType,complete");
		    requireValid(nonempty(event.chainId) && nonempty(event.taskId) && nonempty(candidate.id));
		    requireValid(nonempty(candidate.artifact.path) && nonempty(candidate.artifact.mediaType) && digest3(candidate.artifact.sha256) && candidate.artifact.complete === true);
		    requireValid(digest3(event.codeDigest) && candidate.codeDigest === event.codeDigest && candidate.requestingTaskId === event.taskId);
		    requireValid(canonicalDigest(candidate.policyRef) === canonicalDigest(event.oldRefs.policyRef) && canonicalDigest(candidate.planRef) === canonicalDigest(event.oldRefs.planRef));
		    const prior = index.revisionRequests.get(candidate.id);
		    if (prior) {
		      requireValid(canonicalDigest(prior) === canonicalDigest(event));
		      return copyIndex(index);
		    }
		    const active = index.active.get(event.chainId);
		    requireValid(!!active && canonicalDigest(active) === canonicalDigest(event.oldRefs));
		    requireValid(!index.revisionCandidates.has(candidate.id));
		    requireValid(![...index.revisionCandidates.values()].some((value) => value.ref.id === candidate.ref.id && value.ref.revision === candidate.ref.revision));
		    const next2 = copyIndex(index);
		    next2.revisionRequests.set(candidate.id, structuredClone(event));
		    next2.revisionCandidates.set(candidate.id, structuredClone(candidate));
		    return next2;
		  }
		  if (event.type === "contract/plan-proposed") {
		    exact(event, "type,chainId,plan,producerTaskId");
		    const active = index.active.get(event.chainId);
		    const plan = event.plan;
		    exact(plan, "ref,body,previous,sourceRefs");
		    exact(plan.ref, "id,revision,digest");
		    requireValid(typeof plan.ref.id === "string" && plan.ref.id.length > 0 && Number.isSafeInteger(plan.ref.revision) && plan.ref.revision > 0 && typeof plan.ref.digest === "string" && /^[a-f0-9]{64}$/.test(plan.ref.digest));
		    const key2 = `${plan.ref.id}:${plan.ref.revision}`;
		    const identity = index.planProposals.get(key2);
		    if (identity) {
		      requireValid(canonicalDigest(identity) === canonicalDigest(event));
		      return copyIndex(index);
		    }
		    requireValid(!!active && typeof event.producerTaskId === "string" && event.producerTaskId.trim().length > 0);
		    const policy2 = index.policies.get(`${plan.body.policyRef.id}:${plan.body.policyRef.revision}`);
		    const current = canonicalDigest(plan.body.policyRef) === canonicalDigest(active.policyRef);
		    const amendment = !!policy2 && policy2.sourceRefs.some((id) => {
		      const receipt = index.approvals.get(id);
		      return receipt?.context.kind === "amendment" && receipt.context.chainId === event.chainId && !index.consumedApprovals.has(id) && canonicalDigest({ policyRef: receipt.context.policyRef, planRef: receipt.context.planRef }) === canonicalDigest(active);
		    });
		    requireValid(!!policy2 && canonicalDigest(policy2.ref) === canonicalDigest(plan.body.policyRef) && (current || amendment));
		    requireValid(typeof plan.ref.id === "string" && plan.ref.id.length > 0 && Number.isInteger(plan.ref.revision) && plan.ref.revision > 0);
		    requireValid(canonicalDigest(plan.body) === plan.ref.digest && validatePlan(plan.body, policy2).ok);
		    requireValid(Array.isArray(plan.sourceRefs) && plan.sourceRefs.length > 0 && plan.sourceRefs.every((value) => typeof value === "string" && value.length > 0));
		    if (plan.previous === null) requireValid(plan.ref.revision === 1);
		    else {
		      exact(plan.previous, "id,revision,digest");
		      const previous = index.plans.get(`${plan.previous.id}:${plan.previous.revision}`);
		      requireValid(!!previous && canonicalDigest(previous.ref) === canonicalDigest(plan.previous) && plan.ref.id === plan.previous.id && plan.ref.revision === plan.previous.revision + 1);
		    }
		    const old = index.plans.get(key2);
		    if (old) requireValid(canonicalDigest(old) === canonicalDigest(plan));
		    const next2 = copyIndex(index);
		    next2.plans.set(key2, structuredClone(plan));
		    next2.planProposals.set(key2, structuredClone(event));
		    return next2;
		  }
		  if (event.type === "contract/revision-approved") {
		    exact(event, "type,chainId,candidateRef,approval,newPolicyRef,newPlanRef");
		    for (const ref of [event.candidateRef, event.newPolicyRef, event.newPlanRef]) exact(ref, "id,revision,digest");
		    const receipt = event.approval;
		    exact(receipt, "id,requestId,candidateDigest,context,decision,source,answeredAt");
		    requireValid(receipt.context.kind === "amendment");
		    if (receipt.context.kind !== "amendment") throw new Error("Invalid amendment context");
		    exact(receipt.context, "kind,chainId,taskId,policyRef,planRef,codeDigest");
		    const request = [...index.revisionRequests.values()].find((value) => value.chainId === event.chainId && canonicalDigest(value.candidate.ref) === canonicalDigest(event.candidateRef));
		    requireValid(!!request);
		    requireValid(canonicalDigest(receipt.context) === canonicalDigest({ kind: "amendment", chainId: event.chainId, taskId: request.taskId, ...request.oldRefs, codeDigest: request.codeDigest }));
		    requireValid(receipt.candidateDigest === event.candidateRef.digest && receipt.source === "userQuestions" && receipt.decision === "approved" && Number.isFinite(receipt.answeredAt) && receipt.answeredAt >= 0);
		    requireValid([receipt.id, receipt.requestId].every((value) => typeof value === "string" && value.trim().length > 0));
		    const binding = { chainId: event.chainId, candidateRef: event.candidateRef, approvalId: receipt.id, newPolicyRef: event.newPolicyRef, newPlanRef: event.newPlanRef };
		    const prior = index.revisionApprovals.get(request.candidate.id);
		    if (prior) {
		      requireValid(canonicalDigest(prior) === canonicalDigest(binding) && canonicalDigest(index.approvals.get(receipt.id)) === canonicalDigest(receipt) && consumedApprovalMatches(index, receipt.id, receipt));
		      return copyIndex(index);
		    }
		    requireValid(canonicalDigest(index.active.get(event.chainId)) === canonicalDigest(request.oldRefs));
		    requireValid(!index.consumedApprovals.has(receipt.id));
		    const stored = index.approvals.get(receipt.id);
		    if (stored) requireValid(canonicalDigest(stored) === canonicalDigest(receipt));
		    requireValid(![...index.approvals.values()].some((value) => value.id !== receipt.id && value.requestId === receipt.requestId));
		    const plan = index.planProposals.get(`${event.newPlanRef.id}:${event.newPlanRef.revision}`);
		    requireValid(!!plan && plan.chainId === event.chainId && canonicalDigest(plan.plan.ref) === canonicalDigest(event.newPlanRef) && canonicalDigest(plan.plan.body.policyRef) === canonicalDigest(event.newPolicyRef));
		    requireValid(canonicalDigest(plan.plan.previous) === canonicalDigest(request.oldRefs.planRef));
		    const policy2 = index.policies.get(`${event.newPolicyRef.id}:${event.newPolicyRef.revision}`);
		    requireValid(!!policy2 && canonicalDigest(policy2.ref) === canonicalDigest(event.newPolicyRef));
		    if (canonicalDigest(event.newPolicyRef) !== canonicalDigest(request.oldRefs.policyRef)) requireValid(canonicalDigest(policy2.previous) === canonicalDigest(request.oldRefs.policyRef) && policy2.sourceRefs.includes(receipt.id) && !!stored);
		    const next2 = copyIndex(index);
		    next2.approvals.set(receipt.id, structuredClone(receipt));
		    next2.consumedApprovals.set(receipt.id, canonicalDigest(receipt));
		    next2.revisionApprovals.set(request.candidate.id, structuredClone(binding));
		    return next2;
		  }
		  if (event.type === "contract/failure-correction-approved") {
		    exact(event, "type,chainId,approval,debitIds");
		    const approval2 = event.approval;
		    exact(approval2, "id,requestId,candidateDigest,context,decision,source,answeredAt");
		    requireValid(approval2.context.kind === "budget-correction");
		    if (approval2.context.kind !== "budget-correction") throw new Error("Invalid budget-correction context");
		    const context = approval2.context;
		    exact(context, "kind,chainId,obligationId,debitIds");
		    const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
		    const digest3 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
		    const stringList = (value) => Array.isArray(value) && value.every(nonempty);
		    requireValid([event.chainId, context.chainId, context.obligationId, approval2.id, approval2.requestId].every(nonempty));
		    requireValid(context.chainId === event.chainId);
		    requireValid(stringList(event.debitIds) && event.debitIds.length > 0 && new Set(event.debitIds).size === event.debitIds.length);
		    requireValid(stringList(context.debitIds) && canonicalDigest(context.debitIds) === canonicalDigest(event.debitIds));
		    requireValid(digest3(approval2.candidateDigest));
		    requireValid(approval2.decision === "approved" && approval2.source === "userQuestions" && Number.isFinite(approval2.answeredAt) && approval2.answeredAt >= 0);
		    const prior = index.approvals.get(approval2.id);
		    if (prior) {
		      requireValid(canonicalDigest(prior) === canonicalDigest(approval2) && consumedApprovalMatches(index, approval2.id, approval2));
		      return copyIndex(index);
		    }
		    requireValid(!index.consumedApprovals.has(approval2.id));
		    requireValid(![...index.approvals.values()].some((value) => value.id === approval2.id || value.requestId === approval2.requestId));
		    const voided = new Set([...index.failureLedger.values()].filter((value) => value.action === "void").map((value) => value.debitId));
		    for (const debitId of event.debitIds) {
		      const debit = index.failureLedger.get(debitId);
		      requireValid(!!debit && debit.id === debitId && debit.action === "debit" && debit.debitId === null);
		      requireValid(debit.chainId === event.chainId && debit.obligationId === context.obligationId && !voided.has(debitId));
		      const run = index.runs.get(debit.runId);
		      const assessment = index.assessments.get(debit.assessmentId);
		      requireValid(!!run && run.id === debit.runId && run.chainId === event.chainId && run.origin === "d-gate");
		      requireValid(!!assessment && assessment.id === debit.assessmentId && assessment.runId === run.id && assessment.category === "true-test-failure");
		      const binding = index.obligationBindings.get(`${event.chainId}:${run.planRef.id}:${run.planRef.revision}:${run.itemId}`);
		      requireValid(!!binding && binding.itemId === run.itemId && Array.isArray(binding.obligationIds) && Array.isArray(binding.basisRefs) && binding.basisRefs.length > 0 && binding.basisRefs.every(nonempty));
		      requireValid(assessment.failureObligationIds.length > 0 && assessment.failureObligationIds.every((id) => run.obligationIds.includes(id) && binding.obligationIds.includes(id)));
		      requireValid(run.obligationIds.includes(context.obligationId) && assessment.failureObligationIds.includes(context.obligationId) && assessment.evidenceRefs.length > 0);
		    }
		    const selectedDebits = new Set(event.debitIds);
		    requireValid(![...index.approvals.values()].some((value) => value.context.kind === "budget-correction" && value.context.chainId === event.chainId && value.context.obligationId === context.obligationId && value.context.debitIds.some((id) => selectedDebits.has(id))));
		    const next2 = copyIndex(index);
		    next2.approvals.set(approval2.id, structuredClone(approval2));
		    next2.consumedApprovals.set(approval2.id, canonicalDigest(approval2));
		    return next2;
		  }
		  if (event.type === "contract/plan-adopted") {
		    exact(event, "type,chainId,planRef,expectedPolicyRef,expectedPlanRef,basisRefs,budgetSnapshot,obligationBindings");
		    exact(event.planRef, "id,revision,digest");
		    exact(event.expectedPolicyRef, "id,revision,digest");
		    if (event.expectedPlanRef !== null) exact(event.expectedPlanRef, "id,revision,digest");
		    const proposalKey = `${event.planRef.id}:${event.planRef.revision}`;
		    const proposal = index.planProposals.get(proposalKey);
		    requireValid(!!proposal && proposal.chainId === event.chainId && canonicalDigest(proposal.plan.ref) === canonicalDigest(event.planRef));
		    const adoptionKey = JSON.stringify([event.chainId, event.planRef.id, event.planRef.revision]);
		    const priorAdoption = index.planAdoptions.get(adoptionKey);
		    if (priorAdoption) {
		      requireValid(canonicalDigest(priorAdoption) === canonicalDigest(event));
		      return copyIndex(index);
		    }
		    const active = index.active.get(event.chainId);
		    const plan = index.plans.get(`${event.planRef.id}:${event.planRef.revision}`);
		    requireValid(!!active && !!plan && canonicalDigest(plan.ref) === canonicalDigest(event.planRef));
		    requireValid(canonicalDigest(active.policyRef) === canonicalDigest(event.expectedPolicyRef));
		    const revision = [...index.revisionApprovals.values()].find((value) => value.chainId === event.chainId && canonicalDigest(value.newPlanRef) === canonicalDigest(event.planRef) && canonicalDigest(value.newPolicyRef) === canonicalDigest(plan.body.policyRef));
		    if (plan.previous !== null) {
		      requireValid(!!revision);
		      const receipt = index.approvals.get(revision.approvalId);
		      requireValid(!!receipt && consumedApprovalMatches(index, receipt.id, receipt) && receipt.context.kind === "amendment");
		      if (receipt.context.kind === "amendment") requireValid(canonicalDigest(active) === canonicalDigest({ policyRef: receipt.context.policyRef, planRef: receipt.context.planRef }));
		    } else requireValid(active.planRef === null && canonicalDigest(plan.body.policyRef) === canonicalDigest(active.policyRef));
		    requireValid(Array.isArray(event.basisRefs) && event.basisRefs.length > 0 && event.basisRefs.every((value) => typeof value === "string" && value.length > 0));
		    const replay = canonicalDigest(active.planRef) === canonicalDigest(event.planRef);
		    if (!replay) requireValid(canonicalDigest(active.planRef) === canonicalDigest(event.expectedPlanRef));
		    requireValid(Array.isArray(event.obligationBindings) && event.obligationBindings.length === plan.body.items.length);
		    requireValid(new Set(event.obligationBindings.map((value) => value.itemId)).size === event.obligationBindings.length);
		    const obligations = new Set(plan.body.items.flatMap((item) => [...item.obligationIds]));
		    requireValid(event.budgetSnapshot !== null && typeof event.budgetSnapshot === "object" && !Array.isArray(event.budgetSnapshot));
		    requireValid(Object.keys(event.budgetSnapshot).length === obligations.size && Object.entries(event.budgetSnapshot).every(([id, limit]) => obligations.has(id) && Number.isSafeInteger(limit) && limit > 0));
		    const next2 = copyIndex(index);
		    for (const binding of event.obligationBindings) {
		      exact(binding, "itemId,obligationIds,basisRefs");
		      const item = plan.body.items.find((value) => value.id === binding.itemId);
		      requireValid(!!item && canonicalDigest(item.obligationIds) === canonicalDigest(binding.obligationIds));
		      requireValid(Array.isArray(binding.basisRefs) && binding.basisRefs.length > 0 && binding.basisRefs.every((value) => typeof value === "string" && value.length > 0));
		      const key2 = `${event.chainId}:${event.planRef.id}:${event.planRef.revision}:${binding.itemId}`;
		      const old = index.obligationBindings.get(key2);
		      if (old) requireValid(canonicalDigest(old) === canonicalDigest(binding));
		      else requireValid(!replay);
		      next2.obligationBindings.set(key2, structuredClone(binding));
		    }
		    for (const [id, limit] of Object.entries(event.budgetSnapshot)) {
		      const key2 = `${event.chainId}:${id}`;
		      const old = index.budgetLimits.get(key2);
		      if (old !== void 0) requireValid(old === limit);
		      else requireValid(!replay);
		      next2.budgetLimits.set(key2, limit);
		    }
		    next2.planAdoptions.set(adoptionKey, structuredClone(event));
		    next2.active.set(event.chainId, { policyRef: structuredClone(plan.body.policyRef), planRef: structuredClone(event.planRef) });
		    return next2;
		  }
		  if (event.type === "contract/technical-recovery-recorded") {
		    exact(event, "type,chainId,recovery");
		    const recovery = event.recovery;
		    exact(recovery, "rootId,taskId,operation,attempt,limit,progressDigest,state,basisRefs,lastErrorRef");
		    const reference = (value) => typeof value === "string" && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
		    requireValid(reference(event.chainId) && reference(recovery.rootId) && reference(recovery.taskId));
		    requireValid(["execution", "publication", "delegation", "review-engine"].includes(recovery.operation));
		    requireValid(["pending", "recovered", "exhausted"].includes(recovery.state));
		    requireValid(Number.isSafeInteger(recovery.attempt) && recovery.attempt > 0);
		    requireValid(Number.isSafeInteger(recovery.limit) && recovery.limit > 0 && recovery.attempt <= recovery.limit);
		    requireValid(typeof recovery.progressDigest === "string" && /^[a-f0-9]{64}$/.test(recovery.progressDigest));
		    requireValid(Array.isArray(recovery.basisRefs) && recovery.basisRefs.length > 0 && recovery.basisRefs.every(reference) && new Set(recovery.basisRefs).size === recovery.basisRefs.length);
		    requireValid(recovery.lastErrorRef === null || reference(recovery.lastErrorRef));
		    requireValid(recovery.state !== "exhausted" || recovery.attempt === recovery.limit && recovery.lastErrorRef !== null);
		    const previous = index.technicalRecoveries.get(recovery.rootId);
		    if (previous) {
		      if (canonicalDigest(previous) === canonicalDigest(recovery)) return copyIndex(index);
		      requireValid(previous.rootId === recovery.rootId && previous.operation === recovery.operation && previous.limit === recovery.limit);
		      if (previous.progressDigest !== recovery.progressDigest) {
		        requireValid(previous.state !== "pending" && recovery.state === "pending" && recovery.attempt === 1);
		      } else {
		        requireValid(previous.state === "pending");
		        if (recovery.attempt === previous.attempt) {
		          requireValid(recovery.state === "recovered" || recovery.state === "exhausted" && recovery.attempt === recovery.limit);
		        } else {
		          requireValid(previous.attempt < previous.limit && recovery.attempt === previous.attempt + 1 && recovery.state === "pending" && recovery.lastErrorRef !== null);
		        }
		      }
		    } else {
		      requireValid(recovery.attempt === 1 && recovery.state === "pending");
		    }
		    const next2 = copyIndex(index);
		    next2.technicalRecoveries.set(recovery.rootId, structuredClone(recovery));
		    return next2;
		  }
		  if (event.type === "contract/recovery-checkpoint") {
		    exact(event, "type,chainId,checkpoint");
		    const checkpoint = event.checkpoint;
		    exact(checkpoint, "requestId,taskId,step,candidateRef,errorRef");
		    const reference = (value) => typeof value === "string" && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
		    const digest3 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
		    requireValid(reference(event.chainId) && reference(checkpoint.requestId) && reference(checkpoint.taskId));
		    exact(checkpoint.candidateRef, "id,revision,digest");
		    requireValid(reference(checkpoint.candidateRef.id) && Number.isSafeInteger(checkpoint.candidateRef.revision) && checkpoint.candidateRef.revision > 0 && digest3(checkpoint.candidateRef.digest));
		    requireValid(["requested", "approved", "rebound", "ready", "activated", "activation-failed"].includes(checkpoint.step));
		    requireValid(checkpoint.step === "activation-failed" ? reference(checkpoint.errorRef) : checkpoint.errorRef === null);
		    const requests = [...index.revisionRequests.values()].filter((value) => value.chainId === event.chainId && value.taskId === checkpoint.taskId && canonicalDigest(value.candidate.ref) === canonicalDigest(checkpoint.candidateRef));
		    requireValid(requests.length === 1);
		    const request = requests[0];
		    const candidate = index.revisionCandidates.get(request.candidate.id);
		    requireValid(!!candidate && canonicalDigest(candidate) === canonicalDigest(request.candidate) && candidate.requestingTaskId === request.taskId);
		    const previous = index.recoveries.get(checkpoint.requestId);
		    if (previous) {
		      if (canonicalDigest(previous) === canonicalDigest(checkpoint)) return copyIndex(index);
		      requireValid(previous.taskId === checkpoint.taskId && canonicalDigest(previous.candidateRef) === canonicalDigest(checkpoint.candidateRef));
		      const nextStep = {
		        requested: ["approved"],
		        approved: ["rebound"],
		        rebound: ["ready"],
		        ready: ["activated", "activation-failed"],
		        activated: [],
		        "activation-failed": []
		      };
		      requireValid(nextStep[previous.step]?.includes(checkpoint.step) === true);
		    } else requireValid(checkpoint.step === "requested");
		    const binding = checkpoint.step === "requested" ? void 0 : index.revisionApprovals.get(request.candidate.id);
		    if (checkpoint.step !== "requested") {
		      if (!binding) throw new Error("Invalid contract event");
		      exact(binding, "chainId,candidateRef,approvalId,newPolicyRef,newPlanRef");
		      requireValid(binding.chainId === event.chainId && reference(binding.approvalId) && canonicalDigest(binding.candidateRef) === canonicalDigest(checkpoint.candidateRef));
		      for (const ref of [binding.newPolicyRef, binding.newPlanRef]) {
		        exact(ref, "id,revision,digest");
		        requireValid(reference(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest3(ref.digest));
		      }
		      const receipt = index.approvals.get(binding.approvalId);
		      if (!receipt || receipt.id !== binding.approvalId || !consumedApprovalMatches(index, binding.approvalId, receipt)) throw new Error("Invalid contract event");
		      exact(receipt, "id,requestId,candidateDigest,context,decision,source,answeredAt");
		      if (receipt.context.kind !== "amendment") throw new Error("Invalid contract event");
		      exact(receipt.context, "kind,chainId,taskId,policyRef,planRef,codeDigest");
		      requireValid(receipt.context.chainId === event.chainId && receipt.context.taskId === request.taskId && canonicalDigest(receipt.context.policyRef) === canonicalDigest(request.oldRefs.policyRef) && canonicalDigest(receipt.context.planRef) === canonicalDigest(request.oldRefs.planRef) && receipt.context.codeDigest === request.codeDigest && receipt.candidateDigest === checkpoint.candidateRef.digest && receipt.decision === "approved" && receipt.source === "userQuestions" && Number.isFinite(receipt.answeredAt) && receipt.answeredAt >= 0);
		      const policy2 = index.policies.get(`${binding.newPolicyRef.id}:${binding.newPolicyRef.revision}`);
		      const plan = index.plans.get(`${binding.newPlanRef.id}:${binding.newPlanRef.revision}`);
		      requireValid(!!policy2 && canonicalDigest(policy2.ref) === canonicalDigest(binding.newPolicyRef) && !!plan && canonicalDigest(plan.ref) === canonicalDigest(binding.newPlanRef) && canonicalDigest(plan.body.policyRef) === canonicalDigest(binding.newPolicyRef) && canonicalDigest(plan.previous) === canonicalDigest(request.oldRefs.planRef));
		    }
		    if (checkpoint.step === "rebound" || checkpoint.step === "ready" || checkpoint.step === "activated") {
		      const active = index.active.get(event.chainId);
		      requireValid(!!active && canonicalDigest(active.policyRef) === canonicalDigest(binding.newPolicyRef) && canonicalDigest(active.planRef) === canonicalDigest(binding.newPlanRef));
		    }
		    const next2 = copyIndex(index);
		    next2.recoveries.set(checkpoint.requestId, structuredClone(checkpoint));
		    return next2;
		  }
		  if (event.type === "contract/publication-checkpoint") {
		    exact(event, "type,chainId,publication");
		    const publication = event.publication;
		    exact(publication, "requestId,taskId,phase,sourceRefs,pagePath,contentDigest,step,result");
		    const text2 = (value) => typeof value === "string" && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
		    const digest3 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
		    requireValid(text2(event.chainId) && text2(publication.requestId) && text2(publication.taskId) && (publication.phase === "w2" || publication.phase === "w3") && text2(publication.pagePath) && digest3(publication.contentDigest) && ["requested", "written", "verified", "uncertain"].includes(publication.step));
		    requireValid(Array.isArray(publication.sourceRefs) && publication.sourceRefs.length > 0);
		    for (const ref of publication.sourceRefs) {
		      exact(ref, "id,revision,digest");
		      requireValid(text2(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest3(ref.digest));
		    }
		    const sourceRefKeys = publication.sourceRefs.map((ref) => canonicalDigest({ id: ref.id, revision: ref.revision }));
		    requireValid(new Set(sourceRefKeys).size === publication.sourceRefs.length);
		    if (publication.result !== null) {
		      exact(publication.result, "path,sha256,mediaType,complete");
		      requireValid(text2(publication.result.path) && digest3(publication.result.sha256) && text2(publication.result.mediaType) && typeof publication.result.complete === "boolean");
		    }
		    requireValid(publication.step !== "requested" || publication.result === null);
		    requireValid(publication.step !== "written" || publication.result !== null);
		    requireValid(publication.step !== "verified" || publication.result?.complete === true);
		    const prior = index.pendingPublications.get(publication.requestId);
		    if (prior) {
		      if (canonicalDigest(prior) === canonicalDigest(publication)) return copyIndex(index);
		      const sameIdentity = prior.requestId === publication.requestId && prior.taskId === publication.taskId && prior.phase === publication.phase && prior.pagePath === publication.pagePath && canonicalDigest(prior.sourceRefs) === canonicalDigest(publication.sourceRefs) && prior.contentDigest === publication.contentDigest;
		      requireValid(sameIdentity && (prior.step === "requested" && (publication.step === "written" || publication.step === "uncertain") || prior.step === "written" && (publication.step === "verified" || publication.step === "uncertain") || prior.step === "uncertain" && publication.step === "verified"));
		    } else {
		      requireValid(publication.step === "requested");
		    }
		    const next2 = copyIndex(index);
		    next2.pendingPublications.set(publication.requestId, structuredClone(publication));
		    return next2;
		  }
		  if (event.type === "contract/publication-recorded") {
		    exact(event, "type,chainId,publication");
		    const publication = event.publication;
		    exact(publication, "taskId,phase,sourceRefs,pagePath,contentDigest,result");
		    const text2 = (value) => typeof value === "string" && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
		    const digest3 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
		    requireValid(text2(event.chainId) && text2(publication.taskId) && (publication.phase === "w2" || publication.phase === "w3") && text2(publication.pagePath) && digest3(publication.contentDigest));
		    requireValid(Array.isArray(publication.sourceRefs) && publication.sourceRefs.length > 0);
		    for (const ref of publication.sourceRefs) {
		      exact(ref, "id,revision,digest");
		      requireValid(text2(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest3(ref.digest));
		    }
		    const sourceRefKeys = publication.sourceRefs.map((ref) => canonicalDigest({ id: ref.id, revision: ref.revision }));
		    requireValid(new Set(sourceRefKeys).size === publication.sourceRefs.length);
		    exact(publication.result, "path,sha256,mediaType,complete");
		    requireValid(text2(publication.result.path) && digest3(publication.result.sha256) && text2(publication.result.mediaType) && publication.result.complete === true);
		    const prior = index.publications.get(publication.taskId);
		    if (prior) {
		      requireValid(canonicalDigest(prior) === canonicalDigest(publication));
		      return copyIndex(index);
		    }
		    const matches2 = [...index.pendingPublications.values()].filter((pending) => pending.step === "verified" && pending.taskId === publication.taskId && pending.phase === publication.phase && canonicalDigest(pending.sourceRefs) === canonicalDigest(publication.sourceRefs) && pending.pagePath === publication.pagePath && pending.contentDigest === publication.contentDigest && canonicalDigest(pending.result) === canonicalDigest(publication.result));
		    requireValid(matches2.length === 1);
		    const next2 = copyIndex(index);
		    next2.publications.set(publication.taskId, structuredClone(publication));
		    return next2;
		  }
		  if (event.type === "contract/review-recorded") {
		    exact(event, "type,chainId,review");
		    const review = event.review;
		    exact(review, "reviewTaskId,target,result,reasonKind");
		    const reference = (value) => typeof value === "string" && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
		    const digest3 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
		    requireValid(reference(event.chainId) && reference(review.reviewTaskId));
		    const target = review.target;
		    if (target.kind === "plan") exact(target, "kind,taskId,policyRef,planRef");
		    else if (target.kind === "delivery") exact(target, "kind,taskId,policyRef,planRef,codeDigest");
		    else throw new Error("Invalid review target");
		    requireValid(reference(target.taskId));
		    for (const ref of [target.policyRef, target.planRef]) {
		      exact(ref, "id,revision,digest");
		      requireValid(reference(ref.id) && Number.isSafeInteger(ref.revision) && ref.revision > 0 && digest3(ref.digest));
		    }
		    requireValid(["plan-failure", "implementation-failure", "method-revision", "evidence-supplement", "technical-recovery", "accepted"].includes(review.reasonKind));
		    if (target.kind === "delivery") {
		      requireValid(typeof target.codeDigest === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(target.codeDigest));
		    }
		    const current = resolveContract(index, event.chainId);
		    if (!current.ok) throw new Error("Review target is not bound to an active contract");
		    let reviewPolicy = current.value.policy;
		    let proposal;
		    if (target.kind === "plan") {
		      const key2 = `${target.planRef.id}:${target.planRef.revision}`;
		      proposal = index.planProposals.get(key2);
		      requireValid(!!proposal && proposal.type === "contract/plan-proposed" && proposal.chainId === event.chainId && proposal.producerTaskId === target.taskId);
		      exact(proposal, "type,chainId,plan,producerTaskId");
		      exact(proposal.plan, "ref,body,previous,sourceRefs");
		      exact(proposal.plan.ref, "id,revision,digest");
		      requireValid(canonicalDigest(proposal.plan.ref) === canonicalDigest(target.planRef) && canonicalDigest(proposal.plan.body.policyRef) === canonicalDigest(target.policyRef) && canonicalDigest(proposal.plan.body) === proposal.plan.ref.digest);
		    }
		    if (canonicalDigest(current.value.policy.ref) !== canonicalDigest(target.policyRef)) {
		      requireValid(target.kind === "plan" && !!proposal);
		      const candidatePolicy = index.policies.get(`${target.policyRef.id}:${target.policyRef.revision}`);
		      requireValid(!!candidatePolicy);
		      exact(candidatePolicy, "ref,body,previous,sourceRefs");
		      exact(candidatePolicy.ref, "id,revision,digest");
		      requireValid(canonicalDigest(candidatePolicy.ref) === canonicalDigest(target.policyRef) && canonicalDigest(candidatePolicy.body) === candidatePolicy.ref.digest && validatePolicy(candidatePolicy.body).ok);
		      const previousPolicy = candidatePolicy.previous;
		      if (previousPolicy === null) throw new Error("Invalid amendment policy predecessor");
		      exact(previousPolicy, "id,revision,digest");
		      requireValid(Array.isArray(candidatePolicy.sourceRefs) && candidatePolicy.sourceRefs.length > 0 && candidatePolicy.sourceRefs.every(reference) && new Set(candidatePolicy.sourceRefs).size === candidatePolicy.sourceRefs.length);
		      const active = index.active.get(event.chainId);
		      requireValid(!!active);
		      let approvedAmendmentCount = 0;
		      for (const sourceRef of candidatePolicy.sourceRefs) {
		        const receipt = index.approvals.get(sourceRef);
		        if (!receipt || receipt.id !== sourceRef || receipt.context.kind !== "amendment") continue;
		        exact(receipt, "id,requestId,candidateDigest,context,decision,source,answeredAt");
		        exact(receipt.context, "kind,chainId,taskId,policyRef,planRef,codeDigest");
		        exact(receipt.context.policyRef, "id,revision,digest");
		        exact(receipt.context.planRef, "id,revision,digest");
		        const context = receipt.context;
		        const requests = [...index.revisionRequests.values()].filter((request) => request.chainId === event.chainId && request.taskId === context.taskId && request.taskId === target.taskId && request.candidate.requestingTaskId === request.taskId && request.candidate.ref.digest === receipt.candidateDigest && request.codeDigest === context.codeDigest && canonicalDigest(request.oldRefs) === canonicalDigest({ policyRef: context.policyRef, planRef: context.planRef }));
		        if (requests.length !== 1 || context.chainId !== event.chainId || canonicalDigest(active) !== canonicalDigest({ policyRef: context.policyRef, planRef: context.planRef }) || canonicalDigest(previousPolicy) !== canonicalDigest(context.policyRef) || canonicalDigest(proposal.plan.previous) !== canonicalDigest(requests[0].oldRefs.planRef) || candidatePolicy.ref.id !== context.policyRef.id || candidatePolicy.ref.revision !== context.policyRef.revision + 1 || receipt.source !== "userQuestions" || receipt.decision !== "approved" || !digest3(receipt.candidateDigest) || !reference(receipt.requestId) || !reference(context.taskId) || !Number.isFinite(receipt.answeredAt) || receipt.answeredAt < 0) continue;
		        const revisionApplied = [...index.revisionApprovals.values()].some((binding) => binding.chainId === event.chainId && binding.approvalId === receipt.id && canonicalDigest(binding.candidateRef) === canonicalDigest(requests[0].candidate.ref) && canonicalDigest(binding.newPolicyRef) === canonicalDigest(candidatePolicy.ref) && canonicalDigest(binding.newPlanRef) === canonicalDigest(target.planRef));
		        if (index.consumedApprovals.has(receipt.id)) {
		          requireValid(consumedApprovalMatches(index, receipt.id, receipt));
		          if (!revisionApplied) continue;
		        }
		        approvedAmendmentCount++;
		      }
		      requireValid(approvedAmendmentCount === 1);
		      reviewPolicy = candidatePolicy;
		    }
		    if (target.kind === "plan") {
		      requireValid(!!proposal && validatePlan(proposal.plan.body, reviewPolicy).ok);
		      const stored = [...index.plans.values()].find((value) => canonicalDigest(value.ref) === canonicalDigest(target.planRef));
		      requireValid(!!stored && canonicalDigest(stored) === canonicalDigest(proposal.plan));
		      if (canonicalDigest(current.value.policy.ref) === canonicalDigest(target.policyRef)) {
		        const requests = [...index.revisionRequests.values()].filter((request) => request.chainId === event.chainId && request.taskId === proposal.producerTaskId);
		        const targetBindings = [...index.revisionApprovals.values()].filter((binding) => binding.chainId === event.chainId && canonicalDigest(binding.newPolicyRef) === canonicalDigest(target.policyRef) && canonicalDigest(binding.newPlanRef) === canonicalDigest(target.planRef));
		        if (requests.length === 0) {
		          requireValid(targetBindings.length === 0);
		        } else {
		          const approvedRequests = requests.filter((request) => {
		            const binding = index.revisionApprovals.get(request.candidate.id);
		            const receipt = binding && index.approvals.get(binding.approvalId);
		            return !!binding && binding.chainId === event.chainId && canonicalDigest(binding.candidateRef) === canonicalDigest(request.candidate.ref) && canonicalDigest(binding.newPolicyRef) === canonicalDigest(target.policyRef) && canonicalDigest(binding.newPlanRef) === canonicalDigest(target.planRef) && canonicalDigest(index.active.get(event.chainId)) === canonicalDigest(request.oldRefs) && request.candidate.requestingTaskId === request.taskId && !!receipt && receipt.id === binding.approvalId && consumedApprovalMatches(index, receipt.id, receipt) && receipt.source === "userQuestions" && receipt.decision === "approved" && receipt.candidateDigest === request.candidate.ref.digest && receipt.context.kind === "amendment" && canonicalDigest(receipt.context) === canonicalDigest({
		              kind: "amendment",
		              chainId: request.chainId,
		              taskId: request.taskId,
		              policyRef: request.oldRefs.policyRef,
		              planRef: request.oldRefs.planRef,
		              codeDigest: request.codeDigest
		            }) && canonicalDigest(proposal.plan.previous) === canonicalDigest(request.oldRefs.planRef);
		          });
		          requireValid(approvedRequests.length === 1 && targetBindings.length === 1);
		        }
		      }
		    } else {
		      requireValid(!!current.value.plan && canonicalDigest(current.value.plan.ref) === canonicalDigest(target.planRef));
		    }
		    exact(review.result, "path,sha256,mediaType,complete");
		    requireValid(reference(review.result.path) && digest3(review.result.sha256) && reference(review.result.mediaType) && typeof review.result.complete === "boolean");
		    const prior = index.reviews.get(review.reviewTaskId);
		    if (prior) {
		      requireValid(canonicalDigest(prior) === canonicalDigest(review));
		      return copyIndex(index);
		    }
		    const next2 = copyIndex(index);
		    next2.reviews.set(review.reviewTaskId, structuredClone(review));
		    return next2;
		  }
		  if (event.type === "contract/policy-delta-approved") {
		    exact(event, "type,chainId,policy,approval,approvalRef,deltaDigest");
		    const { policy: policy2, approval: approval2 } = event;
		    exact(policy2, "ref,body,previous,sourceRefs");
		    exact(policy2.ref, "id,revision,digest");
		    exact(approval2, "id,requestId,candidateDigest,context,decision,source,answeredAt");
		    requireValid(typeof event.chainId === "string" && event.chainId.trim().length > 0);
		    exact(approval2.context, "kind,sessionId,repoDir");
		    requireValid(approval2.context.kind === "planning" && approval2.context.sessionId.trim().length > 0 && approval2.context.repoDir === policy2.body.repo.repoDir);
		    requireValid(typeof approval2.id === "string" && approval2.id.trim().length > 0 && typeof approval2.requestId === "string" && approval2.requestId.trim().length > 0 && approval2.source === "userMessage" && approval2.decision === "approved" && Number.isFinite(approval2.answeredAt) && approval2.answeredAt >= 0);
		    requireValid(policy2.previous === null && policy2.ref.revision === 1 && typeof policy2.ref.id === "string" && policy2.ref.id.trim().length > 0 && validatePolicy(policy2.body).ok && canonicalDigest(policy2.body) === policy2.ref.digest && approval2.candidateDigest === policy2.ref.digest && Array.isArray(policy2.sourceRefs) && policy2.sourceRefs.includes(approval2.id) && policy2.sourceRefs.every((value) => typeof value === "string" && value.trim().length > 0) && new Set(policy2.sourceRefs).size === policy2.sourceRefs.length);
		    requireValid(typeof event.deltaDigest === "string" && /^[a-f0-9]{64}$/.test(event.deltaDigest));
		    let approvalRef;
		    try {
		      approvalRef = JSON.parse(event.approvalRef);
		    } catch {
		      approvalRef = null;
		    }
		    requireValid(typeof event.approvalRef === "string" && !!approvalRef && typeof approvalRef === "object" && !Array.isArray(approvalRef));
		    const ref = approvalRef;
		    exact(ref, "path,sha256,mediaType,complete");
		    requireValid(typeof ref.path === "string" && ref.path.trim().length > 0 && typeof ref.sha256 === "string" && /^[a-f0-9]{64}$/.test(ref.sha256) && ref.mediaType === "application/json" && ref.complete === true);
		    const key2 = `${policy2.ref.id}:${policy2.ref.revision}`;
		    const prior = index.policyApprovals.get(approval2.id);
		    if (prior) {
		      requireValid(canonicalDigest(prior) === canonicalDigest(event));
		      return copyIndex(index);
		    }
		    requireValid(!index.approvals.has(approval2.id) && ![...index.approvals.values()].some((value) => value.requestId === approval2.requestId) && ![...index.policyApprovals.values()].some((value) => value.approval.id === approval2.id || value.approval.requestId === approval2.requestId) && !index.policies.has(key2) && !index.active.has(event.chainId));
		    const next2 = copyIndex(index);
		    next2.policies.set(key2, structuredClone(policy2));
		    next2.policyApprovals.set(approval2.id, structuredClone(event));
		    next2.active.set(event.chainId, { policyRef: structuredClone(policy2.ref), planRef: null });
		    return next2;
		  }
		  if (event.type !== "contract/policy-approved") throw new Error("Unsupported contract event");
		  exact(event, "type,chainId,policy,approval");
		  const { policy, approval } = event;
		  if (approval.context.kind === "amendment") {
		    exact(policy, "ref,body,previous,sourceRefs");
		    exact(policy.ref, "id,revision,digest");
		    exact(approval, "id,requestId,candidateDigest,context,decision,source,answeredAt");
		    exact(approval.context, "kind,chainId,taskId,policyRef,planRef,codeDigest");
		    const context = approval.context;
		    const requests = [...index.revisionRequests.values()].filter((value) => value.chainId === event.chainId && value.taskId === context.taskId && value.candidate.ref.digest === approval.candidateDigest && value.codeDigest === context.codeDigest && canonicalDigest(value.oldRefs) === canonicalDigest({ policyRef: context.policyRef, planRef: context.planRef }));
		    requireValid(requests.length === 1 && context.chainId === event.chainId);
		    requireValid(canonicalDigest(index.active.get(event.chainId)) === canonicalDigest(requests[0].oldRefs));
		    requireValid(approval.source === "userQuestions" && approval.decision === "approved" && Number.isFinite(approval.answeredAt) && approval.answeredAt >= 0);
		    requireValid([approval.id, approval.requestId].every((value) => typeof value === "string" && value.trim().length > 0));
		    requireValid(validatePolicy(policy.body).ok && canonicalDigest(policy.body) === policy.ref.digest);
		    requireValid(canonicalDigest(policy.previous) === canonicalDigest(context.policyRef) && policy.ref.id === context.policyRef.id && policy.ref.revision === context.policyRef.revision + 1);
		    requireValid(Array.isArray(policy.sourceRefs) && policy.sourceRefs.includes(approval.id) && policy.sourceRefs.every((value) => typeof value === "string" && value.length > 0));
		    const key2 = `${policy.ref.id}:${policy.ref.revision}`;
		    const prior = index.policies.get(key2);
		    if (prior) {
		      requireValid(canonicalDigest(prior) === canonicalDigest(policy) && canonicalDigest(index.approvals.get(approval.id)) === canonicalDigest(approval));
		      return copyIndex(index);
		    }
		    requireValid(!index.consumedApprovals.has(approval.id) && !index.approvals.has(approval.id) && ![...index.approvals.values()].some((value) => value.requestId === approval.requestId));
		    const next2 = copyIndex(index);
		    next2.policies.set(key2, structuredClone(policy));
		    next2.approvals.set(approval.id, structuredClone(approval));
		    return next2;
		  }
		  exact(policy, "ref,body,previous,sourceRefs");
		  exact(policy.ref, "id,revision,digest");
		  exact(approval, "id,requestId,candidateDigest,context,decision,source,answeredAt");
		  requireValid(approval.context.kind === "planning");
		  exact(approval.context, "kind,sessionId,repoDir");
		  requireValid(typeof event.chainId === "string" && event.chainId.trim().length > 0);
		  requireValid(validatePolicy(policy.body).ok && policy.previous === null);
		  requireValid(typeof policy.ref.id === "string" && policy.ref.id.length > 0 && policy.ref.revision === 1);
		  requireValid(canonicalDigest(policy.body) === policy.ref.digest && approval.candidateDigest === policy.ref.digest);
		  requireValid(approval.source === "userQuestions" && approval.decision === "approved" && Number.isFinite(approval.answeredAt) && approval.answeredAt >= 0);
		  requireValid([approval.id, approval.requestId].every((value) => typeof value === "string" && value.trim().length > 0));
		  if (approval.context.kind !== "planning") throw new Error("Invalid approval context");
		  requireValid(approval.context.repoDir === policy.body.repo.repoDir && typeof approval.context.sessionId === "string" && approval.context.sessionId.trim().length > 0);
		  requireValid(Array.isArray(policy.sourceRefs) && policy.sourceRefs.every((value) => typeof value === "string" && value.length > 0) && policy.sourceRefs.includes(approval.id));
		  const key = `${policy.ref.id}:${policy.ref.revision}`;
		  const existing = index.active.get(event.chainId);
		  if (existing) {
		    requireValid(canonicalDigest(existing.policyRef) === canonicalDigest(policy.ref) && canonicalDigest(index.policies.get(key)) === canonicalDigest(policy) && canonicalDigest(index.approvals.get(approval.id)) === canonicalDigest(approval));
		    return copyIndex(index);
		  }
		  requireValid(!index.consumedApprovals.has(approval.id) && !index.approvals.has(approval.id));
		  requireValid(![...index.approvals.values()].some((value) => value.requestId === approval.requestId));
		  requireValid(!index.policies.has(key));
		  const next = copyIndex(index);
		  next.policies.set(key, structuredClone(policy));
		  next.approvals.set(approval.id, structuredClone(approval));
		  next.consumedApprovals.set(approval.id, canonicalDigest(approval));
		  next.active.set(event.chainId, { policyRef: structuredClone(policy.ref), planRef: null });
		  return next;
		}

		// src/domain/state-machine.ts
		var TASK_TRANSITIONS = {
		  triage: { "task/claimed": "running" },
		  todo: { "task/claimed": "running", "task/archived": "archived", "runtime/round-opened": "ready" },
		  ready: {
		    "task/claimed": "running",
		    "task/blocked": "blocked",
		    "task/archived": "archived",
		    "runtime/round-opened": "ready",
		    "runtime/interrupted": "interrupted"
		  },
		  running: {
		    "task/completed": "done",
		    "task/blocked": "blocked",
		    "task/failed": "failed",
		    "task/heartbeat": "running",
		    "runtime/interrupted": "interrupted",
		    "runtime/retry-scheduled": "ready"
		  },
		  interrupted: { "runtime/round-opened": "ready" },
		  blocked: { "task/unblocked": "ready", "task/archived": "archived" },
		  done: { "task/archived": "archived" },
		  failed: { "task/claimed": "running", "task/blocked": "blocked", "task/archived": "archived" },
		  archived: {}
		};
		var CHAIN_TRANSITIONS = {
		  planning: { "chain/executing": "executing" },
		  executing: {
		    "chain/merge-requested": "awaiting-merge-confirm",
		    "chain/completed": "completed",
		    "chain/blocked": "blocked",
		    "acceptance/requested": "awaiting-human-acceptance",
		    "acceptance/draft-saved": "executing"
		  },
		  // Waiting for a human acceptance is a planned chain state, not a second
		  // interrupted state. A submitted issue batch returns the chain to executing
		  // for the rework round; a full acceptance returns it to executing for W3.
		  "awaiting-human-acceptance": {
		    "acceptance/submitted": "executing",
		    "acceptance/failed": "executing",
		    "acceptance/batch-closed": "executing",
		    "acceptance/confirmation-granted": "executing",
		    "acceptance/passed": "executing",
		    "acceptance/draft-saved": "awaiting-human-acceptance"
		  },
		  "awaiting-merge-confirm": { "chain/completed": "completed" },
		  blocked: { "chain/reopened": "executing" },
		  // 人工恢复唯一出边（其余事件对 blocked 仍非法）
		  completed: {},
		  aborted: {}
		};
		var SPEC_TRANSITIONS = {
		  draft: { "spec-card/approved": "approved" },
		  approved: { "spec-card/tdd-plan-amended": "approved" }
		};
		function step(name2, table, current, kind) {
		  const next = table[current]?.[kind];
		  if (next === void 0) {
		    const guidance = name2 === "task" && current === "blocked" ? "\uFF1B\u4EFB\u52A1\u5DF2 blocked\uFF0C\u4E0D\u8981\u91CD\u8BD5 kanban_complete\u3002\u8BF7\u7528 kanban_comment \u5411\u7528\u6237\u8BF4\u660E\u5B8C\u6574\u539F\u56E0\u4E0E\u6240\u9700\u64CD\u4F5C\uFF0C\u7B49\u5F85\u4EFB\u52A1\u7EA7\u4EBA\u5DE5\u6062\u590D\uFF1B\u6062\u590D\u540E\u5148 claim \u8FDB\u5165 running\uFF0C\u518D\u91CD\u8BD5 kanban_complete" : name2 === "task" && current === "ready" ? "\uFF1Bready \u72B6\u6001\u5FC5\u987B\u5148 claim \u8FDB\u5165 running \u518D complete" : "";
		    throw new Error(`illegal transition: ${current} --${kind}--> (none)${guidance}`);
		  }
		  return next;
		}
		var transitionTask = (c, k) => step("task", TASK_TRANSITIONS, c, k);
		var transitionChain = (c, k) => step("chain", CHAIN_TRANSITIONS, c, k);
		var transitionSpecCard = (c, k) => step("spec", SPEC_TRANSITIONS, c, k);

		// src/domain/execution-contract-version.ts
		var V2_ACCEPTANCE_TTL_MS = 15 * 60 * 1e3;
		var V2_READINESS_MAX_AGE_MS = 5 * 60 * 1e3;
		function isV2ExecutionContract(marker) {
		  return marker === 2;
		}
		function digest(value) {
		  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
		}
		function plainRecord(value) {
		  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
		}
		function exactKeys(value, keys) {
		  const own = Reflect.ownKeys(value);
		  return own.length === keys.length && own.every((key) => typeof key === "string" && keys.includes(key) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"));
		}
		function isV2AcceptanceBinding(value) {
		  if (!plainRecord(value) || !exactKeys(value, [
		    "sessionId",
		    "repoDir",
		    "workspaceDir",
		    "checklistIdentity",
		    "requestText",
		    "policyRef",
		    "policyDigest",
		    "approvalDigest",
		    "artifactIdentity",
		    "requestId",
		    "receiptDigest",
		    "receiptRef",
		    "expiresAt"
		  ])) return false;
		  const binding = value;
		  if (!plainRecord(binding.checklistIdentity) || !exactKeys(binding.checklistIdentity, ["ref", "digest"]) || !plainRecord(binding.policyRef) || !exactKeys(binding.policyRef, ["id", "revision", "digest"]) || !plainRecord(binding.receiptRef) || !exactKeys(binding.receiptRef, ["path", "sha256", "mediaType", "complete"])) return false;
		  return typeof binding.sessionId === "string" && binding.sessionId.trim().length > 0 && isAbsoluteLocalPath(binding.repoDir) && isPathInside(binding.repoDir, binding.workspaceDir) && typeof binding.checklistIdentity.ref === "string" && binding.checklistIdentity.ref.trim().length > 0 && digest(binding.checklistIdentity.digest) && typeof binding.requestText === "string" && typeof binding.policyRef.id === "string" && binding.policyRef.id.trim().length > 0 && Number.isSafeInteger(binding.policyRef.revision) && binding.policyRef.revision > 0 && digest(binding.policyRef.digest) && binding.policyRef.digest === binding.policyDigest && digest(binding.policyDigest) && digest(binding.approvalDigest) && digest(binding.artifactIdentity) && digest(binding.requestId) && digest(binding.receiptDigest) && binding.receiptRef.sha256 === binding.receiptDigest && binding.receiptRef.path === `objects/${binding.receiptDigest}.json` && binding.receiptRef.mediaType === "application/json" && binding.receiptRef.complete === true && typeof binding.expiresAt === "number" && Number.isFinite(binding.expiresAt);
		}

		// src/domain/human-acceptance.ts
		var HUMAN_ACCEPTANCE_ACTOR = "human";
		function isHumanAcceptanceActor(actor) {
		  return actor === HUMAN_ACCEPTANCE_ACTOR;
		}
		function acceptanceAppliesTo(acceptance, candidate) {
		  return acceptance.chainId === candidate.chainId && acceptance.round === candidate.round && acceptance.candidateDigest === candidate.candidateDigest;
		}

		// src/domain/current-review-evidence.ts
		function reviewDeliveryRecord(metadata, repoIndex) {
		  if (repoIndex === 0) return metadata;
		  const entries = metadata?.["additional_deliveries"];
		  const value = Array.isArray(entries) ? entries[repoIndex - 1] : void 0;
		  return value && typeof value === "object" ? value : void 0;
		}
		function reviewDeliveryCommit(metadata, repoIndex) {
		  const commit = reviewDeliveryRecord(metadata, repoIndex)?.["commit_hash"];
		  return typeof commit === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit) ? commit : null;
		}
		function reviewDeliveryTarget(metadata, repoIndex) {
		  const value = reviewDeliveryRecord(metadata, repoIndex);
		  const commit = reviewDeliveryCommit(metadata, repoIndex);
		  const worktree = value?.["worktree_dir"];
		  const branch = value?.["branch"];
		  return commit && typeof worktree === "string" && worktree.length > 0 && typeof branch === "string" && branch.length > 0 ? { commit, worktree, branch } : null;
		}

		// src/domain/contract-budget.ts
		function hasEvidence(refs) {
		  return Array.isArray(refs) && refs.some((ref) => typeof ref === "string" && ref.trim().length > 0);
		}
		function hasValue(value) {
		  return typeof value === "string" && value.trim().length > 0;
		}
		function countTrueGreenFailures(entries, chainId, obligationId) {
		  const scoped = entries.filter(
		    (entry) => entry.chainId === chainId && entry.obligationId === obligationId
		  );
		  const debitById = /* @__PURE__ */ new Map();
		  const conflictingDebitIds = /* @__PURE__ */ new Set();
		  for (const entry of scoped) {
		    if (entry.action !== "debit" || !hasValue(entry.id) || !hasValue(entry.runId)) continue;
		    const existing = debitById.get(entry.id);
		    if (!existing) {
		      debitById.set(entry.id, entry);
		    } else if (existing.runId !== entry.runId) {
		      conflictingDebitIds.add(entry.id);
		    }
		  }
		  const voidedDebitIds = /* @__PURE__ */ new Set();
		  for (const entry of scoped) {
		    if (entry.action !== "void" || !hasValue(entry.debitId) || !hasEvidence(entry.basisRefs) || conflictingDebitIds.has(entry.debitId)) continue;
		    if (debitById.has(entry.debitId)) voidedDebitIds.add(entry.debitId);
		  }
		  const activeRunIds = /* @__PURE__ */ new Set();
		  for (const [debitId, entry] of debitById) {
		    if (!voidedDebitIds.has(debitId)) activeRunIds.add(entry.runId);
		  }
		  return activeRunIds.size;
		}
		function countGreenWindowTrueFailures(entries, chainId, obligationId, windowRunIds) {
		  const debits = new Map(entries.filter((entry) => entry.action === "debit" && hasValue(entry.id)).map((entry) => [entry.id, entry]));
		  const scoped = entries.filter((entry) => {
		    if (entry.chainId !== chainId || entry.obligationId !== obligationId) return false;
		    if (entry.action === "debit") return windowRunIds.has(entry.runId);
		    const debit = debits.get(entry.debitId ?? "");
		    return !!debit && windowRunIds.has(debit.runId);
		  });
		  return countTrueGreenFailures(scoped, chainId, obligationId);
		}

		// src/domain/review-target.ts
		var DELIVERY_TARGET_KEYS = ["kind", "taskId", "policyRef", "planRef", "codeDigest"];
		var PLAN_TARGET_KEYS = ["kind", "taskId", "policyRef", "planRef"];
		var REF_KEYS = ["id", "revision", "digest"];
		var SHA256_PATTERN = /^[a-f0-9]{64}$/;
		var COMMIT_DIGEST_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
		function isPlainRecord(value) {
		  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
		  const prototype = Object.getPrototypeOf(value);
		  return prototype === Object.prototype || prototype === null;
		}
		function hasExactKeys(value, expectedKeys) {
		  const keys = Reflect.ownKeys(value);
		  return keys.length === expectedKeys.length && keys.every((key) => typeof key === "string" && expectedKeys.includes(key));
		}
		function isNonBlankString(value) {
		  return typeof value === "string" && value.trim().length > 0 && value === value.trim();
		}
		function isRef(value) {
		  if (!isPlainRecord(value) || !hasExactKeys(value, REF_KEYS)) return false;
		  return isNonBlankString(value["id"]) && typeof value["revision"] === "number" && Number.isSafeInteger(value["revision"]) && value["revision"] > 0 && typeof value["digest"] === "string" && SHA256_PATTERN.test(value["digest"]);
		}
		function validateDeliveryReviewTargetShape(candidate) {
		  if (!isPlainRecord(candidate) || !hasExactKeys(candidate, DELIVERY_TARGET_KEYS)) {
		    return ["review_evidence.target must be an exact delivery target"];
		  }
		  if (candidate["kind"] !== "delivery" || !isNonBlankString(candidate["taskId"]) || !isRef(candidate["policyRef"]) || !isRef(candidate["planRef"]) || typeof candidate["codeDigest"] !== "string" || !COMMIT_DIGEST_PATTERN.test(candidate["codeDigest"])) {
		    return ["review_evidence.target has an invalid delivery binding"];
		  }
		  return [];
		}
		function validatePlanReviewTargetShape(candidate) {
		  if (!isPlainRecord(candidate) || !hasExactKeys(candidate, PLAN_TARGET_KEYS)) {
		    return ["review_evidence.target must be an exact plan target"];
		  }
		  if (candidate["kind"] !== "plan" || !isNonBlankString(candidate["taskId"]) || !isRef(candidate["policyRef"]) || !isRef(candidate["planRef"])) {
		    return ["review_evidence.target has an invalid plan binding"];
		  }
		  return [];
		}

		// src/domain/runtime-execution.ts
		var RUNTIME_EVENT_KINDS = [
		  "runtime/adopted",
		  "runtime/policy-upgraded",
		  "runtime/round-opened",
		  "runtime/phase-card-created",
		  "runtime/attempt-reserved",
		  "runtime/delivery-anchor-bound",
		  "runtime/attempt-started",
		  "runtime/attempt-ended",
		  "runtime/retry-scheduled",
		  "runtime/retry-cancelled",
		  "runtime/interrupted",
		  "runtime/continue-requested",
		  "runtime/tool-used",
		  "runtime/tool-result",
		  "runtime/tool-finalized",
		  "runtime/launch-prepared",
		  "runtime/launch-observed",
		  "runtime/quality-extension-granted",
		  "runtime/quality-run-bound",
		  "runtime/dt-recheck-run-bound",
		  "runtime/rework-bound",
		  "runtime/completion-intent",
		  "runtime/finalization-pending",
		  "runtime/finalization-settled"
		];
		function runtimeBlockedDispositionActionDigest(input) {
		  return canonicalDigest({
		    requestId: input.requestId,
		    target: input.target,
		    blockEpochId: input.blockEpochId,
		    disposition: input.disposition,
		    reason: input.reason,
		    peerId: input.peerId,
		    ...input.revisionApproval ? { revisionApproval: input.revisionApproval } : {}
		  });
		}
		function runtimeBlockedDispositionQuiescenceDigest(quiescence) {
		  return canonicalDigest(quiescence);
		}
		function deliveryAnchorsForTask(runtime, taskId) {
		  const stored = runtime.deliveryAnchors.get(taskId);
		  if (stored === void 0) return [];
		  return Array.isArray(stored) ? stored : [stored];
		}
		function missingApprovedDeliveryAnchorRepoDirs(anchors, approvedRepoDirs) {
		  return approvedRepoDirs.filter((repoDir) => !anchors.some((anchor) => anchor.repoDir === repoDir));
		}
		function deliveryAnchorSetIssue(input) {
		  const mismatch = input.anchors.length === 0 || input.anchors.some((anchor) => anchor.chainId !== input.chainId || anchor.taskId !== input.taskId || anchor.identity.target.kind !== "task" || anchor.identity.target.chainId !== input.chainId || anchor.identity.target.taskId !== input.taskId || input.target !== void 0 && runtimeTargetKey(anchor.identity.target) !== runtimeTargetKey(input.target) || input.sessionId !== void 0 && anchor.identity.sessionId !== input.sessionId);
		  if (mismatch) {
		    return {
		      code: "anchor-set-binding-mismatch",
		      missingRepoDirs: [],
		      message: "the persisted delivery worktree anchor set does not bind this exact task attempt"
		    };
		  }
		  const missingRepoDirs = missingApprovedDeliveryAnchorRepoDirs(input.anchors, input.approvedRepoDirs);
		  if (missingRepoDirs.length > 0) {
		    return {
		      code: "anchor-missing-for-repo",
		      missingRepoDirs,
		      message: `[anchor-missing-for-repo]: every approved repository requires a persisted delivery worktree anchor before the D attempt can proceed (missing: ${missingRepoDirs.join(", ")}). Bind a delivery worktree anchor for each approved repository, then retry.`
		    };
		  }
		  return null;
		}
		function resolveReworkSources(state, chainId, sourceTaskId, bindings, candidate) {
		  const invalid2 = (reason) => new Error("[rework-source] " + reason + "; restore the completed D handoff and anchors in approved repository order, then retry");
		  const task = state.tasks.get(sourceTaskId);
		  if (!task || task.id !== sourceTaskId || task.chainId !== chainId || task.assignee !== "d" || task.mode !== "execute" || task.status !== "done") {
		    throw invalid2("expected a completed source D task in the same chain");
		  }
		  const metadata = state.handoffs.get(sourceTaskId)?.metadata;
		  const extras = metadata?.["additional_deliveries"];
		  if (!Array.isArray(extras) || extras.length !== bindings.length - 1) throw invalid2("additional_deliveries must cover each additional repository exactly once");
		  const anchors = deliveryAnchorsForTask(state.runtime, sourceTaskId);
		  const issue = deliveryAnchorSetIssue({ anchors, chainId, taskId: sourceTaskId, approvedRepoDirs: bindings.map((binding) => binding.repoDir) });
		  if (issue || anchors.length !== bindings.length) throw invalid2(issue?.message ?? "source anchor count differs from the approved repository count");
		  const sources = /* @__PURE__ */ new Map();
		  for (const [index, binding] of bindings.entries()) {
		    const anchor = anchors[index];
		    const delivery = reviewDeliveryTarget(metadata, index);
		    const extra = extras[index - 1];
		    if (!delivery || anchor.repoDir !== binding.repoDir || sources.has(binding.repoDir) || index > 0 && (!isPlainRecord2(extra) || extra["repo"] !== binding.repoDir) || anchor.branch !== binding.targetBranch || delivery.branch !== anchor.branch || delivery.worktree !== anchor.worktreeDir || binding.executionDir !== void 0 && binding.executionDir !== anchor.worktreeDir) {
		      throw invalid2("source delivery or anchor mismatch at repository " + index + ": " + binding.repoDir);
		    }
		    sources.set(binding.repoDir, { anchor, commit: delivery.commit });
		  }
		  if (candidate) {
		    const source = sources.get(candidate.repoDir);
		    if (!source || candidate.sourceTaskId !== sourceTaskId || candidate.baseSha !== source.commit || candidate.worktreeDir !== source.anchor.worktreeDir || candidate.branch !== source.anchor.branch || candidate.commonGitDir !== source.anchor.commonGitDir) {
		      throw invalid2("rework anchor must inherit the source commit, branch and checkout for " + candidate.repoDir);
		    }
		  }
		  return sources;
		}
		function deliveryAnchorSourceIssue(state, task, anchor) {
		  const active = state.contracts?.active.get(task.chainId);
		  const policy = active ? state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`) : void 0;
		  const bindings = policy ? approvedRepoBindings(policy.body) : [];
		  if (anchor.sourceTaskId && bindings.length > 1) {
		    resolveReworkSources(state, task.chainId, anchor.sourceTaskId, bindings, anchor);
		    return null;
		  }
		  if (anchor.sourceTaskId) {
		    const source = state.tasks.get(anchor.sourceTaskId);
		    const metadata = source ? state.handoffs.get(source.id)?.metadata : void 0;
		    if (!source || source.chainId !== task.chainId || source.assignee !== "d" || source.mode !== "execute" || source.status !== "done" || metadata?.["commit_hash"] !== anchor.baseSha) {
		      return "rework delivery anchor must use the completed source D commit";
		    }
		    return null;
		  }
		  return matchesApprovedRepoBaseline(policy?.body, anchor.repoDir, anchor.baseSha) ? null : "initial delivery anchor must use the approved repository baseline; bind repoDir and baseSha from the same approved policy binding, then retry";
		}
		function emptyRuntimeIndex() {
		  return {
		    adoptedChains: /* @__PURE__ */ new Map(),
		    rounds: /* @__PURE__ */ new Map(),
		    attempts: /* @__PURE__ */ new Map(),
		    retrySchedules: /* @__PURE__ */ new Map(),
		    currentByTarget: /* @__PURE__ */ new Map(),
		    interruptions: /* @__PURE__ */ new Map(),
		    continueReceipts: /* @__PURE__ */ new Map(),
		    phaseCards: /* @__PURE__ */ new Map(),
		    deliveryAnchors: /* @__PURE__ */ new Map(),
		    toolUses: /* @__PURE__ */ new Map(),
		    toolResults: /* @__PURE__ */ new Map(),
		    launches: /* @__PURE__ */ new Map(),
		    qualityWindows: /* @__PURE__ */ new Map(),
		    qualityRunBindings: /* @__PURE__ */ new Map(),
		    dtRecheckRunBindings: /* @__PURE__ */ new Map(),
		    reworkBindings: /* @__PURE__ */ new Map(),
		    completionIntents: /* @__PURE__ */ new Map(),
		    finalization: /* @__PURE__ */ new Map()
		  };
		}
		function runtimeIndexFromWire(wire) {
		  const deliveryAnchors = /* @__PURE__ */ new Map();
		  for (const [taskId, value] of wire.deliveryAnchors ?? []) {
		    const anchors = Array.isArray(value) ? value : [value];
		    deliveryAnchors.set(taskId, anchors);
		  }
		  return {
		    adoptedChains: new Map(wire.adoptedChains),
		    rounds: new Map(wire.rounds),
		    attempts: new Map(wire.attempts),
		    retrySchedules: new Map(wire.retrySchedules),
		    currentByTarget: new Map(wire.currentByTarget),
		    interruptions: new Map(wire.interruptions),
		    continueReceipts: new Map(wire.continueReceipts),
		    phaseCards: new Map(wire.phaseCards),
		    deliveryAnchors,
		    toolUses: new Map(wire.toolUses),
		    toolResults: new Map(wire.toolResults),
		    launches: new Map(wire.launches),
		    qualityWindows: new Map(wire.qualityWindows),
		    qualityRunBindings: new Map(wire.qualityRunBindings),
		    dtRecheckRunBindings: new Map(wire.dtRecheckRunBindings ?? []),
		    reworkBindings: new Map(wire.reworkBindings),
		    completionIntents: new Map(wire.completionIntents),
		    finalization: new Map(wire.finalization)
		  };
		}
		var PAYLOAD_FIELDS = {
		  "runtime/adopted": { required: ["version", "policySnapshot"] },
		  "runtime/policy-upgraded": {
		    required: ["previousPolicySnapshot", "policySnapshot", "reason", "requestId"],
		    optional: ["interruptionId"]
		  },
		  "runtime/round-opened": { required: ["target", "roundId", "previousRoundId", "cause", "controlRef", "policySnapshot"] },
		  "runtime/phase-card-created": { required: ["target", "admissionId", "phaseRevision", "createRequestId", "callId", "taskId", "assignee", "mode", "parentTaskIds"], optional: ["acceptanceCandidateDigest", "acceptanceRound"] },
		  "runtime/attempt-reserved": { required: ["identity", "ordinal", "launchRequestId"] },
		  "runtime/delivery-anchor-bound": { required: ["identity", "chainId", "taskId", "repoDir", "commonGitDir", "worktreeDir", "branch", "baseSha", "sourceTaskId", "initialStatusSha256", "initialFiles"], optional: ["executionMode"] },
		  "runtime/attempt-started": { required: ["identity", "turn", "step", "sessionStartSeq", "roleContextDigest", "taskFactsDigest", "contractRefs"], optional: ["reviewTarget"] },
		  "runtime/attempt-ended": { required: ["identity", "outcome", "failure", "evidenceRefs"] },
		  "runtime/retry-scheduled": { required: ["target", "roundId", "previousAttemptId", "nextOrdinal", "notBefore", "causeRefs"] },
		  "runtime/retry-cancelled": { required: ["target", "roundId", "scheduledOrdinal"], optional: ["controlRef", "hostCauseRef"] },
		  "runtime/interrupted": { required: ["id", "identity", "target", "code", "category", "source", "confidence", "detail", "evidenceRefs"] },
		  "runtime/continue-requested": { required: ["requestId", "target", "expectedInterruptionId", "controlRef", "sourceKind"], optional: ["continuationNote", "qualityScope", "quiescence"] },
		  "runtime/tool-used": {
		    required: ["identity", "callId", "tool", "signatureDigest", "contextDigest", "counterClass"],
		    optional: ["dryRun"]
		  },
		  "runtime/tool-result": { required: ["identity", "callId", "stage", "outcome", "stableCode", "evidenceRefs"] },
		  "runtime/tool-finalized": { required: ["identity", "callId", "finalResult", "evidenceRefs"] },
		  "runtime/launch-prepared": { required: ["identity", "launchRequestId", "messageId", "contentRef", "contentDigest", "notBefore"] },
		  "runtime/launch-observed": { required: ["launchRequestId", "status", "evidenceRefs"] },
		  "runtime/quality-extension-granted": { required: ["window", "controlRef", "expectedContractRefs"] },
		  "runtime/quality-run-bound": { required: ["runId", "windowIds", "identity"] },
		  "runtime/dt-recheck-run-bound": { required: ["runId", "deliveryTaskId", "identity"] },
		  "runtime/rework-bound": { required: ["reworkTaskId", "windowId", "reviewRootId"] },
		  "runtime/completion-intent": { required: ["requestId", "identity", "actor", "contentRef", "digest", "contractRefs"] },
		  "runtime/finalization-pending": { required: ["completionRequestId", "operationKey", "kind", "target", "evidenceRefs"] },
		  "runtime/finalization-settled": { required: ["operationKey", "result", "evidenceRefs"] }
		};
		function record(value, label) {
		  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
		    throw new Error(`runtime schema: ${label} must be a plain object`);
		  }
		  return value;
		}
		function strictKeys(value, allowed, required, label) {
		  for (const key of required) {
		    if (!Object.hasOwn(value, key)) throw new Error(`runtime schema: ${label} is missing ${key}`);
		  }
		  for (const key of Object.keys(value)) {
		    if (!allowed.includes(key)) throw new Error(`runtime schema: unexpected ${label} key ${key}`);
		  }
		}
		function nonEmptyString(value, label) {
		  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`runtime schema: ${label} must be a non-empty string`);
		}
		function safeInteger(value, label, minimum = 0) {
		  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`runtime schema: ${label} must be an integer >= ${minimum}`);
		}
		function stringArray(value, label) {
		  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
		    throw new Error(`runtime schema: ${label} must be an array of non-empty strings`);
		  }
		}
		function digest2(value, label) {
		  if (typeof value !== "string" || !/^[a-f\d]{64}$/i.test(value)) throw new Error(`runtime schema: ${label} must be a SHA-256 digest`);
		}
		function isRuntimeEventKind(kind) {
		  return typeof kind === "string" && RUNTIME_EVENT_KINDS.includes(kind);
		}
		function isPlainRecord2(value) {
		  return typeof value === "object" && value !== null && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
		}
		function validateRuntimeTarget(value, label = "target") {
		  const target = record(value, label);
		  if (target["kind"] === "task") {
		    strictKeys(target, ["kind", "chainId", "taskId"], ["kind", "chainId", "taskId"], label);
		    nonEmptyString(target["chainId"], `${label}.chainId`);
		    nonEmptyString(target["taskId"], `${label}.taskId`);
		    return target;
		  }
		  if (target["kind"] === "orchestration") {
		    strictKeys(target, ["kind", "chainId", "phase"], ["kind", "chainId", "phase"], label);
		    nonEmptyString(target["chainId"], `${label}.chainId`);
		    if (!["p", "pt", "w2", "d", "dt", "w3"].includes(String(target["phase"]))) {
		      throw new Error(`runtime schema: invalid ${label}.phase`);
		    }
		    return target;
		  }
		  throw new Error(`runtime schema: invalid ${label}.kind`);
		}
		function validateRuntimeIdentity(value, label = "identity") {
		  const identity = record(value, label);
		  strictKeys(identity, ["target", "roundId", "attemptId", "sessionId"], ["target", "roundId", "attemptId", "sessionId"], label);
		  validateRuntimeTarget(identity["target"], `${label}.target`);
		  nonEmptyString(identity["roundId"], `${label}.roundId`);
		  nonEmptyString(identity["attemptId"], `${label}.attemptId`);
		  nonEmptyString(identity["sessionId"], `${label}.sessionId`);
		  return identity;
		}
		function validateRuntimePolicySnapshot(value) {
		  const policy = record(value, "policySnapshot");
		  const fields = [
		    "maxAttemptsPerRound",
		    "maxCallsPerToolPerRound",
		    "unchangedFailureLimit",
		    "closeoutReminders",
		    "maxTrueGreenFailures",
		    "maxReworksPerRole",
		    "probeTimeoutMs",
		    "launchTimeoutMs",
		    "retryDelaysMs",
		    "heartbeat"
		  ];
		  strictKeys(policy, [...fields, "deliveryAnchorVersion", "blockedDispositionVersion", "blockedConditionVersion"], fields, "policySnapshot");
		  if (Object.hasOwn(policy, "deliveryAnchorVersion") && policy["deliveryAnchorVersion"] !== 1) {
		    throw new Error("runtime schema: unsupported delivery anchor version");
		  }
		  if (Object.hasOwn(policy, "blockedDispositionVersion") && policy["blockedDispositionVersion"] !== 1) {
		    throw new Error("runtime schema: unsupported blocked disposition version");
		  }
		  if (Object.hasOwn(policy, "blockedConditionVersion") && (policy["blockedConditionVersion"] !== 1 || policy["blockedDispositionVersion"] !== 1)) {
		    throw new Error("runtime schema: unsupported blocked condition version");
		  }
		  for (const key of [
		    "maxAttemptsPerRound",
		    "maxCallsPerToolPerRound",
		    "unchangedFailureLimit",
		    "maxTrueGreenFailures",
		    "probeTimeoutMs",
		    "launchTimeoutMs"
		  ]) safeInteger(policy[key], `policySnapshot.${key}`, 1);
		  safeInteger(policy["closeoutReminders"], "policySnapshot.closeoutReminders");
		  const reworks = record(policy["maxReworksPerRole"], "policySnapshot.maxReworksPerRole");
		  strictKeys(reworks, ["pt", "dt"], ["pt", "dt"], "maxReworksPerRole");
		  safeInteger(reworks["pt"], "maxReworksPerRole.pt", 1);
		  safeInteger(reworks["dt"], "maxReworksPerRole.dt", 1);
		  if (!Array.isArray(policy["retryDelaysMs"]) || policy["retryDelaysMs"].some((delay) => !Number.isSafeInteger(delay) || delay < 0)) {
		    throw new Error("runtime schema: policySnapshot.retryDelaysMs must contain non-negative integers");
		  }
		  const heartbeat = record(policy["heartbeat"], "policySnapshot.heartbeat");
		  strictKeys(
		    heartbeat,
		    ["minIntervalMs", "maxCountedCalls", "maxTotalCalls"],
		    ["minIntervalMs", "maxCountedCalls", "maxTotalCalls"],
		    "policySnapshot.heartbeat"
		  );
		  safeInteger(heartbeat["minIntervalMs"], "heartbeat.minIntervalMs", 1);
		  safeInteger(heartbeat["maxCountedCalls"], "heartbeat.maxCountedCalls", 1);
		  safeInteger(heartbeat["maxTotalCalls"], "heartbeat.maxTotalCalls", 1);
		  return policy;
		}
		function validateWindow(value) {
		  const window2 = record(value, "quality window");
		  strictKeys(
		    window2,
		    ["id", "chainId", "scope", "grantRef", "policyRef", "planRef", "limit", "startingSeq", "createdByControlId"],
		    ["id", "chainId", "scope", "grantRef", "policyRef", "planRef", "limit", "startingSeq", "createdByControlId"],
		    "quality window"
		  );
		  for (const key of ["id", "chainId", "grantRef", "policyRef", "planRef", "createdByControlId"]) {
		    nonEmptyString(window2[key], `quality window.${key}`);
		  }
		  safeInteger(window2["limit"], "quality window.limit", 1);
		  safeInteger(window2["startingSeq"], "quality window.startingSeq");
		  const scope = record(window2["scope"], "quality window.scope");
		  if (scope["kind"] === "green") {
		    strictKeys(scope, ["kind", "obligationId"], ["kind", "obligationId"], "green quality scope");
		    nonEmptyString(scope["obligationId"], "quality window.scope.obligationId");
		  } else if (scope["kind"] === "rework") {
		    strictKeys(scope, ["kind", "role", "reviewRootId"], ["kind", "role", "reviewRootId"], "rework quality scope");
		    if (scope["role"] !== "pt" && scope["role"] !== "dt") throw new Error("runtime schema: invalid rework quality role");
		    nonEmptyString(scope["reviewRootId"], "quality window.scope.reviewRootId");
		  } else {
		    throw new Error("runtime schema: invalid quality window scope");
		  }
		  return window2;
		}
		function assertRuntimeEvent(envelope) {
		  if (!isRuntimeEventKind(envelope.kind)) return;
		  const schema = PAYLOAD_FIELDS[envelope.kind];
		  const payload = record(envelope.payload, envelope.kind);
		  strictKeys(payload, [...schema.required, ...schema.optional ?? []], schema.required, envelope.kind);
		  if (envelope.kind === "runtime/adopted") {
		    if (payload["version"] !== 1) throw new Error("runtime schema: unsupported runtime protocol version");
		    validateRuntimePolicySnapshot(payload["policySnapshot"]);
		    if (envelope.taskId !== null) throw new Error("runtime schema: runtime/adopted must be chain-scoped");
		    return;
		  }
		  if (envelope.kind === "runtime/policy-upgraded") {
		    validateRuntimePolicySnapshot(payload["previousPolicySnapshot"]);
		    validateRuntimePolicySnapshot(payload["policySnapshot"]);
		    nonEmptyString(payload["reason"], "policy upgrade reason");
		    nonEmptyString(payload["requestId"], "policy upgrade requestId");
		    if (Object.hasOwn(payload, "interruptionId")) nonEmptyString(payload["interruptionId"], "policy upgrade interruptionId");
		    if (envelope.taskId !== null) throw new Error("runtime schema: runtime/policy-upgraded must be chain-scoped");
		    return;
		  }
		  const validateTarget = (targetValue) => {
		    const target = validateRuntimeTarget(targetValue);
		    if (target.chainId !== envelope.chainId) throw new Error("runtime schema: target chainId mismatch");
		    if (target.kind === "task" ? envelope.taskId !== target.taskId : envelope.kind !== "runtime/phase-card-created" && envelope.taskId !== null) {
		      throw new Error("runtime schema: event taskId does not match its target");
		    }
		    return target;
		  };
		  const validateIdentity = (identityValue) => {
		    const identity = validateRuntimeIdentity(identityValue);
		    validateTarget(identity.target);
		    return identity;
		  };
		  switch (envelope.kind) {
		    case "runtime/round-opened":
		      validateTarget(payload["target"]);
		      nonEmptyString(payload["roundId"], "roundId");
		      if (payload["previousRoundId"] !== null) nonEmptyString(payload["previousRoundId"], "previousRoundId");
		      if (!["initial", "continue", "blocked-disposition"].includes(String(payload["cause"]))) throw new Error("runtime schema: invalid round cause");
		      nonEmptyString(payload["controlRef"], "controlRef");
		      validateRuntimePolicySnapshot(payload["policySnapshot"]);
		      break;
		    case "runtime/phase-card-created": {
		      const target = validateTarget(payload["target"]);
		      if (target.kind !== "orchestration") throw new Error("runtime schema: phase-card-created requires an orchestration target");
		      for (const key of ["admissionId", "createRequestId", "callId", "taskId", "assignee", "mode"]) nonEmptyString(payload[key], key);
		      safeInteger(payload["phaseRevision"], "phaseRevision");
		      stringArray(payload["parentTaskIds"], "parentTaskIds");
		      if (new Set(payload["parentTaskIds"]).size !== payload["parentTaskIds"].length) {
		        throw new Error("runtime schema: duplicate parentTaskIds");
		      }
		      const hasAcceptanceDigest = Object.hasOwn(payload, "acceptanceCandidateDigest");
		      const hasAcceptanceRound = Object.hasOwn(payload, "acceptanceRound");
		      if (hasAcceptanceDigest !== hasAcceptanceRound) {
		        throw new Error("runtime schema: acceptance candidate digest and round must be bound together");
		      }
		      if (hasAcceptanceDigest) {
		        const candidateDigest = payload["acceptanceCandidateDigest"];
		        const acceptanceRound = payload["acceptanceRound"];
		        if (candidateDigest === null !== (acceptanceRound === null)) {
		          throw new Error("runtime schema: acceptance candidate digest and round nullability must match");
		        }
		        if (candidateDigest !== null) digest2(candidateDigest, "acceptanceCandidateDigest");
		        if (acceptanceRound !== null) safeInteger(acceptanceRound, "acceptanceRound", 1);
		      }
		      if (payload["taskId"] !== envelope.taskId) throw new Error("runtime schema: phase-card-created taskId mismatch");
		      break;
		    }
		    case "runtime/attempt-reserved": {
		      validateIdentity(payload["identity"]);
		      safeInteger(payload["ordinal"], "ordinal", 1);
		      nonEmptyString(payload["launchRequestId"], "launchRequestId");
		      break;
		    }
		    case "runtime/delivery-anchor-bound": {
		      const identity = validateIdentity(payload["identity"]);
		      if (identity.target.kind !== "task") throw new Error("runtime schema: delivery anchor requires a task identity");
		      if (payload["executionMode"] !== void 0 && payload["executionMode"] !== "checkout" && payload["executionMode"] !== "in-repo-worktree") {
		        throw new Error("runtime schema: delivery anchor executionMode is invalid");
		      }
		      for (const key of ["repoDir", "commonGitDir", "worktreeDir", "branch"]) nonEmptyString(payload[key], key);
		      if (typeof payload["baseSha"] !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(payload["baseSha"])) {
		        throw new Error("runtime schema: delivery anchor baseSha must be a Git commit id");
		      }
		      if (payload["sourceTaskId"] !== null) nonEmptyString(payload["sourceTaskId"], "sourceTaskId");
		      digest2(payload["initialStatusSha256"], "initialStatusSha256");
		      if (!Array.isArray(payload["initialFiles"])) throw new Error("runtime schema: initialFiles must be an array");
		      const paths = /* @__PURE__ */ new Set();
		      for (const raw of payload["initialFiles"]) {
		        const file2 = record(raw, "delivery anchor input");
		        strictKeys(file2, ["path", "status", "sha256"], ["path", "status", "sha256"], "delivery anchor input");
		        nonEmptyString(file2["path"], "initialFiles.path");
		        if (file2["path"].startsWith("/") || file2["path"].split("/").includes("..")) {
		          throw new Error("runtime schema: initialFiles.path must be repository-relative");
		        }
		        if (paths.has(file2["path"])) throw new Error("runtime schema: duplicate initialFiles.path");
		        paths.add(file2["path"]);
		        if (typeof file2["status"] !== "string" || !/^[ MADRCU?!]{2}$/.test(file2["status"])) {
		          throw new Error("runtime schema: invalid initialFiles.status");
		        }
		        if (file2["sha256"] !== null) digest2(file2["sha256"], "initialFiles.sha256");
		      }
		      break;
		    }
		    case "runtime/attempt-started": {
		      validateIdentity(payload["identity"]);
		      for (const key of ["turn", "step", "sessionStartSeq"]) safeInteger(payload[key], key);
		      digest2(payload["roleContextDigest"], "roleContextDigest");
		      digest2(payload["taskFactsDigest"], "taskFactsDigest");
		      stringArray(payload["contractRefs"], "contractRefs");
		      if (payload["reviewTarget"] !== void 0) {
		        const target = payload["reviewTarget"];
		        const errors = isPlainRecord2(target) && target["kind"] === "plan" ? validatePlanReviewTargetShape(target) : validateDeliveryReviewTargetShape(target);
		        if (errors.length > 0) throw new Error("runtime schema: invalid review target");
		      }
		      break;
		    }
		    case "runtime/attempt-ended":
		      validateIdentity(payload["identity"]);
		      if (!["success", "failure", "cancelled", "unknown"].includes(String(payload["outcome"]))) throw new Error("runtime schema: invalid attempt outcome");
		      if (payload["failure"] !== null) {
		        const failure = record(payload["failure"], "failure");
		        strictKeys(failure, ["code", "category", "detail", "blocker"], ["code", "category", "detail"], "failure");
		        nonEmptyString(failure["code"], "failure.code");
		        nonEmptyString(failure["category"], "failure.category");
		        nonEmptyString(failure["detail"], "failure.detail");
		        if (failure["blocker"] !== void 0) {
		          const blocker = record(failure["blocker"], "failure.blocker");
		          strictKeys(blocker, ["kind", "cwd"], ["kind", "cwd"], "failure.blocker");
		          if (blocker["kind"] !== "ocr-preflight-unavailable" || failure["code"] !== "real-blocker" || failure["category"] !== "environment-unavailable" || payload["outcome"] !== "failure") {
		            throw new Error("runtime schema: invalid OCR preflight blocker");
		          }
		          nonEmptyString(blocker["cwd"], "failure.blocker.cwd");
		        }
		      }
		      stringArray(payload["evidenceRefs"], "evidenceRefs");
		      break;
		    case "runtime/retry-scheduled":
		      validateTarget(payload["target"]);
		      for (const key of ["roundId", "previousAttemptId"]) nonEmptyString(payload[key], key);
		      safeInteger(payload["nextOrdinal"], "nextOrdinal", 1);
		      safeInteger(payload["notBefore"], "notBefore");
		      stringArray(payload["causeRefs"], "causeRefs");
		      break;
		    case "runtime/retry-cancelled":
		      validateTarget(payload["target"]);
		      nonEmptyString(payload["roundId"], "roundId");
		      safeInteger(payload["scheduledOrdinal"], "scheduledOrdinal", 1);
		      if (payload["controlRef"] === void 0 === (payload["hostCauseRef"] === void 0)) {
		        throw new Error("runtime schema: retry-cancelled requires exactly one controlRef or hostCauseRef");
		      }
		      if (payload["controlRef"] !== void 0) nonEmptyString(payload["controlRef"], "controlRef");
		      if (payload["hostCauseRef"] !== void 0) nonEmptyString(payload["hostCauseRef"], "hostCauseRef");
		      break;
		    case "runtime/interrupted": {
		      const target = validateTarget(payload["target"]);
		      if (payload["identity"] !== null) {
		        const identity = validateIdentity(payload["identity"]);
		        if (JSON.stringify(identity.target) !== JSON.stringify(target)) throw new Error("runtime schema: interruption identity target mismatch");
		      }
		      nonEmptyString(payload["id"], "interruption id");
		      if (!["user-cancelled", "host-interrupted", "model-unavailable", "runtime-unavailable", "configuration-invalid", "activity-unknown", "closeout-missing", "runtime-limit", "tool-limit", "green-limit", "rework-limit", "unknown"].includes(String(payload["code"]))) {
		        throw new Error("runtime schema: invalid interruption code");
		      }
		      if (!["correctable-input", "contract-evidence-missing", "real-quality-failure", "environment-unavailable", "runtime-assembly", "session-protocol", "permission-denied", "unknown"].includes(String(payload["category"]))) {
		        throw new Error("runtime schema: invalid interruption category");
		      }
		      if (!["host", "gate", "tool", "role-report", "watchdog"].includes(String(payload["source"]))) throw new Error("runtime schema: invalid interruption source");
		      if (!["verified", "reported", "unknown"].includes(String(payload["confidence"]))) throw new Error("runtime schema: invalid interruption confidence");
		      nonEmptyString(payload["detail"], "interruption detail");
		      stringArray(payload["evidenceRefs"], "evidenceRefs");
		      break;
		    }
		    case "runtime/continue-requested":
		      validateTarget(payload["target"]);
		      for (const key of ["requestId", "expectedInterruptionId", "controlRef"]) nonEmptyString(payload[key], key);
		      if (!["board", "main-user", "role-user", "role-command", "blocked-disposition"].includes(String(payload["sourceKind"]))) throw new Error("runtime schema: invalid continue sourceKind");
		      if (payload["continuationNote"] !== void 0 && typeof payload["continuationNote"] !== "string") throw new Error("runtime schema: continuationNote must be a string");
		      if (payload["qualityScope"] !== void 0) stringArray(payload["qualityScope"], "qualityScope");
		      break;
		    case "runtime/tool-used":
		      validateIdentity(payload["identity"]);
		      for (const key of ["callId", "tool"]) nonEmptyString(payload[key], key);
		      digest2(payload["signatureDigest"], "signatureDigest");
		      digest2(payload["contextDigest"], "contextDigest");
		      if (!["ordinary", "closeout", "read-only", "heartbeat", "host-owned"].includes(String(payload["counterClass"]))) throw new Error("runtime schema: invalid counterClass");
		      if (payload["dryRun"] !== void 0 && typeof payload["dryRun"] !== "boolean") throw new Error("runtime schema: dryRun must be a boolean");
		      break;
		    case "runtime/tool-result":
		      validateIdentity(payload["identity"]);
		      nonEmptyString(payload["callId"], "callId");
		      if (payload["stage"] !== "dispatch" && payload["stage"] !== "final") throw new Error("runtime schema: invalid tool result stage");
		      if (!["success", "failure", "cancelled", "unknown"].includes(String(payload["outcome"]))) throw new Error("runtime schema: invalid tool result outcome");
		      if (payload["stableCode"] !== null) nonEmptyString(payload["stableCode"], "stableCode");
		      stringArray(payload["evidenceRefs"], "evidenceRefs");
		      break;
		    case "runtime/tool-finalized": {
		      validateIdentity(payload["identity"]);
		      nonEmptyString(payload["callId"], "callId");
		      const result = record(payload["finalResult"], "finalResult");
		      strictKeys(result, ["outcome", "stableCode"], ["outcome", "stableCode"], "finalResult");
		      if (!["success", "failure", "cancelled", "unknown"].includes(String(result["outcome"]))) throw new Error("runtime schema: invalid final tool outcome");
		      if (result["stableCode"] !== null) nonEmptyString(result["stableCode"], "finalResult.stableCode");
		      stringArray(payload["evidenceRefs"], "evidenceRefs");
		      break;
		    }
		    case "runtime/launch-prepared":
		      validateIdentity(payload["identity"]);
		      for (const key of ["launchRequestId", "messageId", "contentRef"]) nonEmptyString(payload[key], key);
		      digest2(payload["contentDigest"], "contentDigest");
		      safeInteger(payload["notBefore"], "notBefore");
		      break;
		    case "runtime/launch-observed":
		      nonEmptyString(payload["launchRequestId"], "launchRequestId");
		      if (!["queued", "claimed", "activated", "rejected", "unknown"].includes(String(payload["status"]))) throw new Error("runtime schema: invalid launch status");
		      stringArray(payload["evidenceRefs"], "evidenceRefs");
		      break;
		    case "runtime/quality-extension-granted":
		      validateWindow(payload["window"]);
		      nonEmptyString(payload["controlRef"], "controlRef");
		      stringArray(payload["expectedContractRefs"], "expectedContractRefs");
		      break;
		    case "runtime/quality-run-bound":
		      nonEmptyString(payload["runId"], "runId");
		      stringArray(payload["windowIds"], "windowIds");
		      validateIdentity(payload["identity"]);
		      break;
		    case "runtime/dt-recheck-run-bound":
		      nonEmptyString(payload["runId"], "runId");
		      nonEmptyString(payload["deliveryTaskId"], "deliveryTaskId");
		      validateIdentity(payload["identity"]);
		      break;
		    case "runtime/rework-bound":
		      for (const key of ["reworkTaskId", "windowId", "reviewRootId"]) nonEmptyString(payload[key], key);
		      break;
		    case "runtime/completion-intent":
		      nonEmptyString(payload["requestId"], "requestId");
		      validateIdentity(payload["identity"]);
		      for (const key of ["actor", "contentRef"]) nonEmptyString(payload[key], key);
		      digest2(payload["digest"], "digest");
		      stringArray(payload["contractRefs"], "contractRefs");
		      break;
		    case "runtime/finalization-pending":
		      for (const key of ["completionRequestId", "operationKey", "kind"]) nonEmptyString(payload[key], key);
		      validateTarget(payload["target"]);
		      stringArray(payload["evidenceRefs"], "evidenceRefs");
		      break;
		    case "runtime/finalization-settled":
		      nonEmptyString(payload["operationKey"], "operationKey");
		      if (!["success", "failed", "unknown"].includes(String(payload["result"]))) throw new Error("runtime schema: invalid finalization result");
		      stringArray(payload["evidenceRefs"], "evidenceRefs");
		      break;
		    default:
		      throw new Error("runtime schema: unsupported event kind");
		  }
		}
		function runtimeTargetKey(target) {
		  validateRuntimeTarget(target);
		  return target.kind === "task" ? JSON.stringify(["task", target.chainId, target.taskId]) : JSON.stringify(["orchestration", target.chainId, target.phase]);
		}
		function nextAttemptOrdinal(runtime, targetKey, roundId) {
		  let ordinal = 1;
		  for (const attempt of runtime.attempts.values()) {
		    if (attempt.identity.roundId === roundId && runtimeTargetKey(attempt.identity.target) === targetKey) ordinal++;
		  }
		  return ordinal;
		}
		function currentRuntimeRetry(runtime, target) {
		  const targetKey = runtimeTargetKey(target);
		  const current = runtime.currentByTarget.get(targetKey);
		  if (!current || current.attemptId || current.interruptionId) return void 0;
		  const ordinal = nextAttemptOrdinal(runtime, targetKey, current.roundId);
		  return runtime.retrySchedules.get(JSON.stringify([targetKey, current.roundId, ordinal]));
		}
		function hasTaskRuntimeHistory(state, task) {
		  const key = runtimeTargetKey({ kind: "task", taskId: task.id, chainId: task.chainId });
		  if (state.runtime.currentByTarget.get(key)?.attemptId) return true;
		  for (const collection of [state.runtime.attempts, state.runtime.launches]) {
		    for (const value of collection.values()) if (runtimeTargetKey(value.identity.target) === key) return true;
		  }
		  return state.events.some((event) => event.taskId === task.id && (event.kind === "task/session-created" || event.kind === "task/claimed"));
		}
		function canCheckEmptyRound(state, task, stop) {
		  return !stop.identity && stop.confidence === "verified" && stop.target.kind === "task" && stop.target.taskId === task.id && stop.target.chainId === task.chainId && state.runtime.currentByTarget.get(runtimeTargetKey(stop.target))?.interruptionId === stop.id && !task.resumeSessionId && task.sessionId === "kbn-" + task.id && !hasTaskRuntimeHistory(state, task);
		}
		function canCheckEmptyOrchestrationRound(state, target, stop) {
		  if (target.kind !== "orchestration" || stop.identity !== null || stop.confidence !== "verified" || runtimeTargetKey(stop.target) !== runtimeTargetKey(target)) return false;
		  const key = runtimeTargetKey(target);
		  const current = state.runtime.currentByTarget.get(key);
		  if (!current || current.interruptionId !== stop.id || current.attemptId !== null) return false;
		  const roundId = current.roundId;
		  if ([...state.runtime.attempts.values()].some((attempt) => runtimeTargetKey(attempt.identity.target) === key && attempt.identity.roundId === roundId)) return false;
		  if ([...state.runtime.launches.values()].some((launch) => runtimeTargetKey(launch.identity.target) === key && launch.identity.roundId === roundId)) return false;
		  return [...state.runtime.continueReceipts.values()].some((receipt) => receipt.roundId === roundId && runtimeTargetKey(receipt.target) === key && receipt.quiescence !== void 0);
		}
		var RUNTIME_ORCHESTRATION_PHASES = ["p", "pt", "w2", "d", "dt", "w3"];
		function runtimeOrchestrationPhaseOrder(phase) {
		  return RUNTIME_ORCHESTRATION_PHASES.indexOf(phase);
		}
		function latestRuntimeOrchestrationPhase(state, chainId) {
		  for (let index = state.events.length - 1; index >= 0; index--) {
		    const event = state.events[index];
		    if (event.chainId !== chainId || event.kind !== "runtime/round-opened") continue;
		    const target = event.payload["target"];
		    if (!isPlainRecord2(target) || target["kind"] !== "orchestration" || target["chainId"] !== chainId) continue;
		    const phase = target["phase"];
		    if (typeof phase === "string" && RUNTIME_ORCHESTRATION_PHASES.includes(phase)) {
		      return phase;
		    }
		  }
		  return null;
		}
		function runtimeOrchestrationTargetIsCurrent(state, target) {
		  return latestRuntimeOrchestrationPhase(state, target.chainId) === target.phase;
		}
		function runtimeCurrentAttemptSettledOrAbsent(state, current) {
		  if (current.attemptId === null) return true;
		  const targetKey = runtimeTargetKey(current.target);
		  return [...state.runtime.attempts.values()].some((attempt) => runtimeTargetKey(attempt.identity.target) === targetKey && attempt.identity.roundId === current.roundId && attempt.identity.attemptId === current.attemptId && attempt.status === "settled");
		}
		function activeRuntimeQualityContract(state, chainId) {
		  const active = state.contracts?.active.get(chainId);
		  const policyRef = active?.policyRef;
		  const planRef = active?.planRef;
		  const plan = planRef ? state.contracts?.plans.get(`${planRef.id}:${planRef.revision}`) : void 0;
		  if (!policyRef || !planRef || !plan || canonicalDigest(plan.ref) !== canonicalDigest(planRef)) return null;
		  return {
		    policyRefKey: `${policyRef.id}@${policyRef.revision}:${policyRef.digest}`,
		    planRefKey: `${planRef.id}@${planRef.revision}:${planRef.digest}`,
		    plan
		  };
		}
		function currentRuntimeGreenQualityWindow(state, chainId, obligationId) {
		  const approved = activeRuntimeQualityContract(state, chainId);
		  if (!approved) return void 0;
		  return [...state.runtime.qualityWindows.values()].filter((window2) => window2.chainId === chainId && window2.scope.kind === "green" && window2.scope.obligationId === obligationId && window2.policyRef === approved.policyRefKey && window2.planRef === approved.planRefKey).sort((left, right) => right.startingSeq - left.startingSeq)[0];
		}
		function countRuntimeGreenWindowFailures(state, window2, entries = [
		  ...state.contracts?.failureLedger.values() ?? []
		]) {
		  if (window2.scope.kind !== "green") return 0;
		  const obligationId = window2.scope.obligationId;
		  const windowRunRequests = new Set([...state.runtime.qualityRunBindings.values()].filter((binding) => binding.windowIds.includes(window2.id)).map((binding) => binding.runId));
		  const windowRunIds = new Set([...state.contracts?.runs.values() ?? []].filter((run) => windowRunRequests.has(run.requestId)).map((run) => run.id));
		  return countGreenWindowTrueFailures(entries, window2.chainId, obligationId, windowRunIds);
		}
		function runtimeGreenWindowForRun(state, run, obligationId) {
		  const binding = state.runtime.qualityRunBindings.get(run.requestId);
		  if (!binding || binding.identity.target.kind !== "task" || binding.identity.target.taskId !== run.taskId || binding.identity.target.chainId !== run.chainId || binding.identity.sessionId !== run.sessionId) return void 0;
		  return binding.windowIds.map((id) => state.runtime.qualityWindows.get(id)).find((window2) => !!window2 && window2.chainId === run.chainId && window2.scope.kind === "green" && window2.scope.obligationId === obligationId && window2.policyRef === `${run.policyRef.id}@${run.policyRef.revision}:${run.policyRef.digest}` && window2.planRef === `${run.planRef.id}@${run.planRef.revision}:${run.planRef.digest}`);
		}
		function currentRuntimeReworkQualityWindow(state, chainId, role, reviewRootId) {
		  const approved = activeRuntimeQualityContract(state, chainId);
		  if (!approved) return void 0;
		  return [...state.runtime.qualityWindows.values()].filter((window2) => window2.chainId === chainId && window2.scope.kind === "rework" && window2.scope.role === role && window2.scope.reviewRootId === reviewRootId && window2.policyRef === approved.policyRefKey && window2.planRef === approved.planRefKey).sort((left, right) => right.startingSeq - left.startingSeq)[0];
		}
		function runtimeReworkWindowUsage(state, windowId, reviewRootId) {
		  return [...state.runtime.reworkBindings.values()].filter((binding) => binding.windowId === windowId && (reviewRootId === void 0 || binding.reviewRootId === reviewRootId)).length;
		}
		function isVoidReviewTask(task, events) {
		  if (task.status !== "archived") return false;
		  if (task.mode !== "review-plan" && task.mode !== "review-impl") return false;
		  return !events.some((event) => event.taskId === task.id && (event.kind === "review/passed" || event.kind === "review/failed" || event.kind === "review/gave-up"));
		}
		function limitSourceWindowIds(interruption) {
		  const ids = interruption.evidenceRefs.filter((ref) => ref.startsWith("quality-window:")).map((ref) => ref.slice("quality-window:".length));
		  if (ids.length === 0) return void 0;
		  if (ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length) return null;
		  return ids;
		}
		function explicitLimitSourceWindows(state, chainId, interruption) {
		  const ids = limitSourceWindowIds(interruption);
		  if (ids === void 0 || ids === null) return ids;
		  const windows = ids.map((id) => state.runtime.qualityWindows.get(id));
		  if (windows.some((window2) => !window2 || window2.chainId !== chainId)) return null;
		  const resolved = windows;
		  if (!resolved.every((window2) => window2.policyRef === resolved[0].policyRef && window2.planRef === resolved[0].planRef)) return null;
		  return resolved;
		}
		function activeExhaustedGreenScope(state, chainId, obligations) {
		  const scope = [];
		  for (const obligationId of obligations) {
		    const window2 = currentRuntimeGreenQualityWindow(state, chainId, obligationId);
		    if (!window2) return null;
		    if (window2.limit > 0 && countRuntimeGreenWindowFailures(state, window2) >= window2.limit) {
		      scope.push(obligationId);
		    }
		  }
		  return [...new Set(scope)].sort();
		}
		function runtimeLimitGateState(state, target, interruption) {
		  const invalid2 = { status: "invalid", scope: [] };
		  if (!interruption || runtimeTargetKey(interruption.target) !== runtimeTargetKey(target)) return invalid2;
		  if (target.kind === "orchestration" && !runtimeOrchestrationTargetIsCurrent(state, target)) return invalid2;
		  const approved = activeRuntimeQualityContract(state, target.chainId);
		  if (!approved) return invalid2;
		  const explicit = explicitLimitSourceWindows(state, target.chainId, interruption);
		  if (explicit === null) return invalid2;
		  if (interruption.code === "green-limit") {
		    if (target.kind !== "task") return invalid2;
		    const task = state.tasks.get(target.taskId);
		    if (!task || task.chainId !== target.chainId || task.assignee !== "d" || task.mode !== "execute") return invalid2;
		    const activeObligations = new Set(approved.plan.body.items.filter((item) => item.method === "automated").flatMap((item) => item.obligationIds));
		    if (explicit !== void 0) {
		      if (explicit.some((window2) => window2.scope.kind !== "green")) return invalid2;
		      const superseded = explicit[0].policyRef !== approved.policyRefKey || explicit[0].planRef !== approved.planRefKey;
		      if (superseded) {
		        const obligations = [...new Set(explicit.flatMap((window2) => window2.scope.kind === "green" ? [window2.scope.obligationId] : []))].filter((id) => activeObligations.has(id));
		        const currentScope2 = activeExhaustedGreenScope(state, target.chainId, obligations);
		        return currentScope2 && currentScope2.length ? { status: "active", scope: currentScope2 } : { status: "superseded", scope: [] };
		      }
		      const scope = [];
		      for (const window2 of explicit) {
		        if (window2.scope.kind !== "green") return invalid2;
		        const obligationId = window2.scope.obligationId;
		        const current = currentRuntimeGreenQualityWindow(state, target.chainId, obligationId);
		        if (!current || current.id !== window2.id || window2.limit <= 0 || countRuntimeGreenWindowFailures(state, window2) < window2.limit) continue;
		        scope.push(obligationId);
		      }
		      return scope.length ? { status: "active", scope: [...new Set(scope)].sort() } : { status: "superseded", scope: [] };
		    }
		    const obligationRefs = interruption.evidenceRefs.filter((ref) => ref.startsWith("quality-obligation:")).map((ref) => ref.slice("quality-obligation:".length));
		    if (obligationRefs.length === 0 || obligationRefs.some((id) => !id.trim()) || new Set(obligationRefs).size !== obligationRefs.length) return invalid2;
		    const candidates = [...new Set(obligationRefs.filter((id) => activeObligations.has(id)))].sort();
		    if (candidates.length === 0) return { status: "superseded", scope: [] };
		    const currentScope = activeExhaustedGreenScope(state, target.chainId, candidates);
		    if (!currentScope) return invalid2;
		    return currentScope.length ? { status: "active", scope: currentScope } : { status: "superseded", scope: [] };
		  }
		  if (interruption.code === "rework-limit") {
		    const rootRef = interruption.evidenceRefs.find((ref) => ref.startsWith("rework-root:"));
		    const roleRef = interruption.evidenceRefs.find((ref) => ref.startsWith("rework-role:"));
		    const rootId = rootRef?.slice("rework-root:".length).trim();
		    const role = roleRef?.slice("rework-role:".length);
		    if (!rootId || role !== "pt" && role !== "dt") return invalid2;
		    if (target.kind === "task") {
		      const task = state.tasks.get(target.taskId);
		      if (!task || task.chainId !== target.chainId || task.assignee !== role || task.mode !== (role === "pt" ? "review-plan" : "review-impl")) return invalid2;
		    } else if (target.phase !== role) return invalid2;
		    const policy = state.runtime.adoptedChains.get(target.chainId);
		    const limit = policy?.maxReworksPerRole[role];
		    if (!policy || !Number.isSafeInteger(limit) || limit <= 0) return invalid2;
		    const scope = [`rework-role:${role}`, `rework-root:${rootId}`].sort();
		    const current = currentRuntimeReworkQualityWindow(state, target.chainId, role, rootId);
		    if (explicit !== void 0) {
		      if (explicit.length !== 1) return invalid2;
		      const window2 = explicit[0];
		      if (window2.scope.kind !== "rework" || window2.scope.role !== role || window2.scope.reviewRootId !== rootId) return invalid2;
		      const superseded = window2.policyRef !== approved.policyRefKey || window2.planRef !== approved.planRefKey;
		      if (superseded) {
		        return current && current.limit === limit && runtimeReworkWindowUsage(state, current.id, rootId) >= current.limit ? { status: "active", scope } : { status: "superseded", scope: [] };
		      }
		      if (!current || current.id !== window2.id || current.limit !== limit) {
		        return { status: "superseded", scope: [] };
		      }
		      return runtimeReworkWindowUsage(state, window2.id, rootId) >= window2.limit ? { status: "active", scope } : { status: "superseded", scope: [] };
		    }
		    if (current) {
		      return current.limit === limit && runtimeReworkWindowUsage(state, current.id, rootId) >= current.limit ? { status: "active", scope } : { status: "superseded", scope: [] };
		    }
		    const historical = [...state.runtime.qualityWindows.values()].some((window2) => window2.chainId === target.chainId && window2.scope.kind === "rework" && window2.scope.role === role && window2.scope.reviewRootId === rootId);
		    return historical ? { status: "superseded", scope: [] } : invalid2;
		  }
		  return invalid2;
		}
		function runtimeContinuationWindowReady(state, target, interruption) {
		  if (interruption.code === "green-limit" || interruption.code === "rework-limit") {
		    return runtimeLimitGateState(state, target, interruption).status !== "invalid";
		  }
		  return true;
		}
		function runtimeTerminalReviewGate(state, task) {
		  if (task.status !== "done") return null;
		  const chain = state.chains.get(task.chainId);
		  if (!chain || chain.status !== "executing" && chain.status !== "blocked") return null;
		  const phase = task.assignee === "pt" && task.mode === "review-plan" ? "pt" : task.assignee === "dt" && task.mode === "review-impl" ? "dt" : null;
		  if (!phase) return null;
		  const latest = [...state.tasks.values()].filter((candidate) => candidate.chainId === task.chainId && candidate.assignee === task.assignee && candidate.mode === task.mode && !isVoidReviewTask(candidate, state.events)).at(-1);
		  if (latest?.id !== task.id) return null;
		  const target = { kind: "orchestration", chainId: task.chainId, phase };
		  if (!runtimeOrchestrationTargetIsCurrent(state, target)) return null;
		  const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
		  const stop = current?.interruptionId ? state.runtime.interruptions.get(current.interruptionId) : void 0;
		  if (!stop || stop.code !== "rework-limit" || runtimeTargetKey(stop.target) !== runtimeTargetKey(target) || !stop.evidenceRefs.includes(`rework-role:${phase}`) || !stop.identity && !canCheckEmptyOrchestrationRound(state, target, stop) || !runtimeContinuationWindowReady(state, target, stop)) return null;
		  return { target, stop };
		}
		function runtimeAttemptKey(identity) {
		  validateRuntimeIdentity(identity);
		  return JSON.stringify([runtimeTargetKey(identity.target), identity.roundId, identity.attemptId, identity.sessionId]);
		}
		function runtimeToolUseKey(identity, callId) {
		  validateRuntimeIdentity(identity);
		  nonEmptyString(callId, "callId");
		  return JSON.stringify([runtimeTargetKey(identity.target), identity.roundId, identity.attemptId, identity.sessionId, callId]);
		}
		function copyRuntimePolicy(policy) {
		  validateRuntimePolicySnapshot(policy);
		  return {
		    ...policy,
		    maxReworksPerRole: { ...policy.maxReworksPerRole },
		    retryDelaysMs: [...policy.retryDelaysMs],
		    heartbeat: { ...policy.heartbeat }
		  };
		}

		// src/domain/dt-recheck.ts
		function resolveDtDeliveryTask(state, reviewer) {
		  if (reviewer.assignee !== "dt" || reviewer.mode !== "review-impl" || !reviewer.parents.length || new Set(reviewer.parents).size !== reviewer.parents.length) return null;
		  const parents = reviewer.parents.map((id) => state.tasks.get(id));
		  if (parents.some((parent) => !parent || parent.chainId !== reviewer.chainId)) return null;
		  const deliveries = parents.filter((parent) => !!parent && parent.assignee === "d" && parent.mode === "execute");
		  return deliveries.length === 1 && deliveries[0].status === "done" ? deliveries[0] : null;
		}

		// src/domain/runtime-projection.ts
		function validateContinueQuiescence(value) {
		  if (!isPlainRecord2(value)) throw new Error("runtime projection: continue request requires Host quiescence proof");
		  if (value["kind"] === "never-launched") {
		    const sessionId2 = value["sessionId"];
		    if (typeof sessionId2 !== "string" || !sessionId2 || value["attemptCount"] !== 0 || value["launchCount"] !== 0) {
		      throw new Error("runtime projection: continue request never-launched proof is invalid");
		    }
		    return { kind: "never-launched", sessionId: sessionId2, attemptCount: 0, launchCount: 0 };
		  }
		  if (value["kind"] !== "host-agent") {
		    throw new Error("runtime projection: continue request quiescence kind is invalid");
		  }
		  const evidence = value["evidence"];
		  if (!isPlainRecord2(evidence)) throw new Error("runtime projection: continue request quiescence evidence is invalid");
		  const sessionId = evidence["sessionId"];
		  const agentId = evidence["agentId"];
		  if (typeof sessionId !== "string" || !sessionId || typeof agentId !== "string" || agentId !== sessionId) {
		    throw new Error("runtime projection: continue request quiescence evidence is not bound to one Agent");
		  }
		  const lists = ["liveDescendantAgentIds", "terminalSessionIds", "inactiveOneShotDescendantIds"];
		  for (const key of lists) {
		    const list2 = evidence[key];
		    if (!Array.isArray(list2) || list2.some((item) => typeof item !== "string" || !item)) {
		      throw new Error("runtime projection: continue request quiescence evidence list is invalid");
		    }
		  }
		  if (evidence["stoppedJobIds"] !== void 0 && (!Array.isArray(evidence["stoppedJobIds"]) || evidence["stoppedJobIds"].some((item) => typeof item !== "string" || !item))) {
		    throw new Error("runtime projection: continue request stopped-job evidence is invalid");
		  }
		  if (evidence["agentPresence"] !== void 0 && evidence["agentPresence"] !== "present" && evidence["agentPresence"] !== "absent") {
		    throw new Error("runtime projection: continue request Agent presence evidence is invalid");
		  }
		  if (evidence["liveDescendantAgentIds"].length > 0) {
		    throw new Error("runtime projection: continue request still has live descendants");
		  }
		  return {
		    kind: "host-agent",
		    evidence: {
		      sessionId,
		      agentId,
		      ...evidence["agentPresence"] === void 0 ? {} : { agentPresence: evidence["agentPresence"] },
		      liveDescendantAgentIds: [],
		      ...evidence["stoppedJobIds"] === void 0 ? {} : { stoppedJobIds: [...evidence["stoppedJobIds"]] },
		      terminalSessionIds: [...evidence["terminalSessionIds"]],
		      inactiveOneShotDescendantIds: [...evidence["inactiveOneShotDescendantIds"]],
		      drainedContinuableChildIds: Array.isArray(evidence["drainedContinuableChildIds"]) ? [...evidence["drainedContinuableChildIds"]] : []
		    }
		  };
		}
		function sameTarget(a, b) {
		  return runtimeTargetKey(a) === runtimeTargetKey(b);
		}
		function requireAdopted(state, chainId) {
		  if (!state.runtime.adoptedChains.has(chainId)) {
		    throw new Error("runtime projection: event requires an adopted V2 chain");
		  }
		}
		function requireTargetChain(target, chainId) {
		  if (target.chainId !== chainId) throw new Error("runtime projection: target chain mismatch");
		}
		function requireTask(state, target) {
		  if (target.kind !== "task") throw new Error("runtime projection: task target required");
		  const task = state.tasks.get(target.taskId);
		  if (!task || task.chainId !== target.chainId) throw new Error("runtime projection: unknown task target");
		  return task;
		}
		function updateTask(state, taskId, status) {
		  const task = state.tasks.get(taskId);
		  if (!task) throw new Error("runtime projection: unknown task " + taskId);
		  const tasks = new Map(state.tasks);
		  tasks.set(taskId, { ...task, status });
		  return { ...state, tasks };
		}
		function transitionTask2(state, taskId, eventKind) {
		  const task = state.tasks.get(taskId);
		  if (!task) throw new Error("runtime projection: unknown task " + taskId);
		  return updateTask(state, taskId, transitionTask(task.status, eventKind));
		}
		function equalStringArrays(a, b) {
		  return a.length === b.length && a.every((value, index) => value === b[index]);
		}
		function policyKey(value) {
		  return JSON.stringify([
		    value.deliveryAnchorVersion ?? null,
		    value.maxAttemptsPerRound,
		    value.maxCallsPerToolPerRound,
		    value.unchangedFailureLimit,
		    value.closeoutReminders,
		    value.maxTrueGreenFailures,
		    value.maxReworksPerRole.pt,
		    value.maxReworksPerRole.dt,
		    value.probeTimeoutMs,
		    value.launchTimeoutMs,
		    value.retryDelaysMs,
		    value.heartbeat.minIntervalMs,
		    value.heartbeat.maxCountedCalls,
		    value.heartbeat.maxTotalCalls
		  ]);
		}
		function duplicate(map, key, label) {
		  if (map.has(key)) throw new Error(`runtime projection: duplicate ${label} ${key}`);
		}
		function eventData(event) {
		  assertRuntimeEvent(event);
		  return event.payload;
		}
		function exactString(value, label) {
		  if (typeof value !== "string" || value.length === 0) throw new Error(`runtime projection: invalid ${label}`);
		  return value;
		}
		function runtimeTaskStatusAllowed(task, allowed, eventKind) {
		  if (!allowed.includes(task.status)) {
		    throw new Error(`runtime projection: ${eventKind} cannot change task status ${task.status}`);
		  }
		}
		function projectionWith(state, runtime, tasks = state.tasks) {
		  return { ...state, runtime, tasks };
		}
		var RuntimeRetryDeferred = class extends Error {
		};
		function applyRuntimeEvent(state, event) {
		  if (!isRuntimeEventKind(event.kind)) return state;
		  assertRuntimeEvent(event);
		  const p = eventData(event);
		  const runtime = state.runtime;
		  if (event.kind === "runtime/adopted") {
		    const chain = state.chains.get(event.chainId);
		    if (!chain || chain.executionContractVersion !== 2) {
		      throw new Error("runtime projection: runtime adoption requires a V2 chain");
		    }
		    duplicate(runtime.adoptedChains, event.chainId, "chain adoption");
		    const policySnapshot = copyRuntimePolicy(p["policySnapshot"]);
		    const adoptedChains = new Map(runtime.adoptedChains).set(event.chainId, policySnapshot);
		    return projectionWith(state, { ...runtime, adoptedChains });
		  }
		  requireAdopted(state, event.chainId);
		  if (event.kind === "runtime/policy-upgraded") {
		    if (event.author !== "human") {
		      throw new Error("runtime projection: policy upgrade is human-authored");
		    }
		    const adopted = runtime.adoptedChains.get(event.chainId);
		    const previous = copyRuntimePolicy(p["previousPolicySnapshot"]);
		    const next = copyRuntimePolicy(p["policySnapshot"]);
		    if (canonicalDigest(previous) !== canonicalDigest(adopted)) {
		      throw new Error("runtime projection: policy upgrade does not start from the adopted policy");
		    }
		    if (canonicalDigest(previous) === canonicalDigest(next)) {
		      throw new Error("runtime projection: policy upgrade does not change the adopted policy");
		    }
		    const boundInterruptionId = typeof p["interruptionId"] === "string" ? p["interruptionId"] : null;
		    const interrupted = [...runtime.currentByTarget.values()].filter((current) => current.target.chainId === event.chainId && current.interruptionId !== null);
		    if (interrupted.length > 0) {
		      if (!boundInterruptionId || interrupted.length !== 1 || interrupted[0]?.interruptionId !== boundInterruptionId) {
		        throw new Error("runtime projection: policy upgrade does not bind the current interruption");
		      }
		    } else if (boundInterruptionId) {
		      throw new Error("runtime projection: policy upgrade names a non-current interruption");
		    }
		    const adoptedChains = new Map(runtime.adoptedChains).set(event.chainId, next);
		    return projectionWith(state, { ...runtime, adoptedChains });
		  }
		  if (event.kind === "runtime/round-opened") {
		    const target = validateRuntimeTarget(p["target"]);
		    requireTargetChain(target, event.chainId);
		    const targetKey = runtimeTargetKey(target);
		    const current = runtime.currentByTarget.get(targetKey);
		    const roundId = exactString(p["roundId"], "roundId");
		    duplicate(runtime.rounds, roundId, "round");
		    const previousRoundId = p["previousRoundId"];
		    const cause = p["cause"];
		    if (previousRoundId === null) {
		      if (current || cause !== "initial") throw new Error("runtime projection: initial round conflicts with current target");
		    } else {
		      if (!current || current.roundId !== previousRoundId) throw new Error("runtime projection: stale previous round");
		      if (cause === "initial") throw new Error("runtime projection: initial round cannot replace a prior round");
		      if (cause === "continue" && (!current.interruptionId || ![...runtime.continueReceipts.values()].some((receipt) => receipt.target.kind === target.kind && sameTarget(receipt.target, target) && receipt.expectedInterruptionId === current.interruptionId && receipt.controlRef === p["controlRef"]))) {
		        throw new Error("runtime projection: continue round has no matching trusted continue receipt");
		      }
		    }
		    const adopted = runtime.adoptedChains.get(event.chainId);
		    if (cause === "blocked-disposition" && adopted.blockedDispositionVersion === 1) {
		      const prior = state.events.at(-1);
		      const receipt = prior && isPlainRecord2(prior.payload) && isPlainRecord2(prior.payload["runtimeDisposition"]) ? prior.payload["runtimeDisposition"] : null;
		      if (target.kind !== "task" || !prior || prior.kind !== "task/unblocked" || prior.author !== "system" || prior.chainId !== event.chainId || prior.taskId !== target.taskId || !receipt || receipt["controlRef"] !== p["controlRef"] || receipt["roundId"] !== roundId || receipt["previousRoundId"] !== previousRoundId) {
		        throw new Error("runtime projection: blocked-disposition round requires its adjacent persisted unblock receipt");
		      }
		    }
		    const policySnapshot = copyRuntimePolicy(p["policySnapshot"]);
		    if (policyKey(policySnapshot) !== policyKey(adopted)) {
		      throw new Error("runtime projection: round policy differs from adopted policy");
		    }
		    let next = state;
		    if (target.kind === "task") {
		      const task = requireTask(state, target);
		      if (task.status === "done" || task.status === "archived" || task.status === "blocked") {
		        throw new Error("runtime projection: round cannot reopen terminal or blocked task");
		      }
		      if (previousRoundId !== null && task.status === "interrupted" || previousRoundId === null && task.status === "todo") {
		        next = transitionTask2(state, task.id, event.kind);
		      }
		    }
		    const round = {
		      id: roundId,
		      target,
		      previousRoundId,
		      cause,
		      controlRef: p["controlRef"],
		      policySnapshot,
		      openedAt: event.at
		    };
		    const rounds = new Map(runtime.rounds).set(roundId, round);
		    const currentByTarget = new Map(runtime.currentByTarget);
		    if (target.kind === "orchestration") {
		      const targetOrder = runtimeOrchestrationPhaseOrder(target.phase);
		      for (const [key, existing] of currentByTarget) {
		        if (!existing.interruptionId || key === targetKey || existing.target.kind !== "orchestration" || existing.target.chainId !== event.chainId) continue;
		        const existingOrder = runtimeOrchestrationPhaseOrder(existing.target.phase);
		        if (existingOrder < 0 || targetOrder < 0 || existingOrder >= targetOrder) continue;
		        if (!runtimeCurrentAttemptSettledOrAbsent(state, existing)) continue;
		        currentByTarget.set(key, { ...existing, interruptionId: null });
		      }
		    }
		    currentByTarget.set(targetKey, {
		      target,
		      roundId,
		      attemptId: null,
		      interruptionId: null
		    });
		    let continueReceipts = runtime.continueReceipts;
		    if (cause === "continue") {
		      const matches2 = [...continueReceipts.entries()].find(([, receipt]) => receipt.controlRef === p["controlRef"]);
		      if (matches2) {
		        continueReceipts = new Map(continueReceipts);
		        continueReceipts.set(matches2[0], { ...matches2[1], roundId });
		      }
		    }
		    return projectionWith(next, { ...runtime, rounds, currentByTarget, continueReceipts });
		  }
		  if (event.kind === "runtime/phase-card-created") {
		    const target = validateRuntimeTarget(p["target"]);
		    requireTargetChain(target, event.chainId);
		    if (target.kind !== "orchestration") throw new Error("runtime projection: phase card requires orchestration target");
		    const createRequestId = p["createRequestId"];
		    duplicate(runtime.phaseCards, createRequestId, "phase card receipt");
		    const targetKey = runtimeTargetKey(target);
		    const current = runtime.currentByTarget.get(targetKey);
		    const attempt = current && !current.interruptionId && [...runtime.attempts.values()].find((value) => sameTarget(value.identity.target, target) && value.identity.roundId === current.roundId && value.identity.attemptId === current.attemptId);
		    if (!attempt || attempt.status !== "active") {
		      throw new Error("runtime projection: phase card requires the current active orchestration attempt");
		    }
		    if (p["admissionId"] !== `phase:${canonicalDigest(attempt.identity)}`) {
		      throw new Error("runtime projection: phase card admission does not match the current attempt");
		    }
		    const taskId = p["taskId"];
		    const task = state.tasks.get(taskId);
		    if (!task || task.chainId !== event.chainId || event.taskId !== taskId) {
		      throw new Error("runtime projection: phase card references an unknown or cross-chain task");
		    }
		    const previous = state.events.at(-1);
		    if (!previous || previous.kind !== "task/created" || previous.chainId !== event.chainId || previous.taskId !== taskId) {
		      throw new Error("runtime projection: phase-card-created must follow its task/created event in one batch");
		    }
		    const commit = previous.payload["phaseCardCommit"];
		    if (typeof commit !== "object" || commit === null || Array.isArray(commit)) {
		      throw new Error("runtime projection: task/created is missing its phase admission commit");
		    }
		    const commitRecord = commit;
		    const requiredCommitKeys = ["admissionId", "createRequestId", "callId", "phase", "phaseRevision", "parentTaskIds"];
		    const optionalCommitKeys = ["acceptanceCandidateDigest", "acceptanceRound"];
		    const commitKeys = [...requiredCommitKeys, ...optionalCommitKeys];
		    if (Object.keys(commitRecord).some((key) => !commitKeys.includes(key)) || requiredCommitKeys.some((key) => !Object.hasOwn(commitRecord, key))) {
		      throw new Error("runtime projection: unexpected phase admission commit key set");
		    }
		    const commitHasAcceptanceDigest = Object.hasOwn(commitRecord, "acceptanceCandidateDigest");
		    const receiptHasAcceptanceDigest = Object.hasOwn(p, "acceptanceCandidateDigest");
		    const commitHasAcceptanceRound = Object.hasOwn(commitRecord, "acceptanceRound");
		    const receiptHasAcceptanceRound = Object.hasOwn(p, "acceptanceRound");
		    if (commitHasAcceptanceDigest !== receiptHasAcceptanceDigest || commitHasAcceptanceRound !== receiptHasAcceptanceRound || commitHasAcceptanceDigest !== commitHasAcceptanceRound || commitHasAcceptanceDigest && commitRecord["acceptanceCandidateDigest"] !== p["acceptanceCandidateDigest"] || commitHasAcceptanceRound && commitRecord["acceptanceRound"] !== p["acceptanceRound"]) {
		      throw new Error("runtime projection: phase receipt candidate binding does not match task creation commit");
		    }
		    if (commitRecord["admissionId"] !== p["admissionId"] || commitRecord["createRequestId"] !== p["createRequestId"] || commitRecord["callId"] !== p["callId"] || commitRecord["phaseRevision"] !== p["phaseRevision"] || commitRecord["phase"] !== target.phase || !Array.isArray(commitRecord["parentTaskIds"]) || !equalStringArrays(commitRecord["parentTaskIds"], p["parentTaskIds"])) {
		      throw new Error("runtime projection: phase receipt does not match task creation commit");
		    }
		    if (target.phase === "w3") {
		      const requiresCandidateBinding = state.runtime.adoptedChains.get(target.chainId)?.deliveryAnchorVersion === 1;
		      if (requiresCandidateBinding && (!receiptHasAcceptanceDigest || !receiptHasAcceptanceRound)) {
		        throw new Error("runtime projection: new V2 W3 phase receipt requires an acceptance candidate binding");
		      }
		      if (receiptHasAcceptanceDigest) {
		        const digest3 = p["acceptanceCandidateDigest"];
		        const round = p["acceptanceRound"];
		        const candidate = state.acceptances?.candidates.get(target.chainId);
		        const acceptance = state.acceptances?.acceptances.get(target.chainId);
		        if (candidate) {
		          if (typeof digest3 !== "string" || candidate.candidateDigest !== digest3 || !acceptance || round !== candidate.round || round !== acceptance.round || !acceptanceAppliesTo(acceptance, candidate)) {
		            throw new Error("runtime projection: W3 receipt does not match the current accepted candidate");
		          }
		        } else if (digest3 !== null || round !== null) {
		          throw new Error("runtime projection: W3 receipt names an unavailable acceptance candidate");
		        }
		      }
		    } else if (receiptHasAcceptanceDigest && p["acceptanceCandidateDigest"] !== null || receiptHasAcceptanceRound && p["acceptanceRound"] !== null) {
		      throw new Error("runtime projection: acceptance candidate binding is only valid for W3");
		    }
		    if (task.assignee !== p["assignee"] || task.mode !== p["mode"] || !equalStringArrays(task.parents, p["parentTaskIds"])) {
		      throw new Error("runtime projection: phase card identity or parents do not match created task");
		    }
		    const phaseCards = new Map(runtime.phaseCards).set(createRequestId, {
		      target,
		      admissionId: p["admissionId"],
		      phaseRevision: p["phaseRevision"],
		      createRequestId,
		      callId: p["callId"],
		      taskId,
		      assignee: p["assignee"],
		      mode: p["mode"],
		      parentTaskIds: [...p["parentTaskIds"]],
		      ...receiptHasAcceptanceDigest ? {
		        acceptanceCandidateDigest: p["acceptanceCandidateDigest"],
		        acceptanceRound: p["acceptanceRound"]
		      } : {}
		    });
		    return projectionWith(state, { ...runtime, phaseCards });
		  }
		  if (event.kind === "runtime/attempt-reserved") {
		    const identity = validateRuntimeIdentity(p["identity"]);
		    const targetKey = runtimeTargetKey(identity.target);
		    const current = runtime.currentByTarget.get(targetKey);
		    const existing = [...runtime.attempts.values()].find((attempt2) => attempt2.identity.roundId === identity.roundId && sameTarget(attempt2.identity.target, identity.target) && (attempt2.status === "reserved" || attempt2.status === "active"));
		    if (existing && current?.attemptId === existing.identity.attemptId && current.roundId === identity.roundId && p["ordinal"] === existing.ordinal) {
		      return projectionWith(state, { ...runtime });
		    }
		    if (!current || current.roundId !== identity.roundId || current.attemptId !== null || current.interruptionId) {
		      throw new Error("runtime projection: attempt reservation is stale or already occupied");
		    }
		    const ordinal = p["ordinal"];
		    const expectedOrdinal = nextAttemptOrdinal(runtime, targetKey, identity.roundId);
		    const policy = runtime.rounds.get(identity.roundId)?.policySnapshot;
		    if (!policy || ordinal !== expectedOrdinal || ordinal > policy.maxAttemptsPerRound) {
		      throw new Error("runtime projection: invalid or exhausted attempt ordinal");
		    }
		    if (ordinal > 1) {
		      const retryKey = JSON.stringify([targetKey, identity.roundId, ordinal]);
		      const scheduled = runtime.retrySchedules.get(retryKey);
		      if (!scheduled || scheduled.cancelled) throw new Error("runtime projection: retry attempt was not scheduled or was cancelled");
		      if (!(event.at >= scheduled.notBefore)) throw new RuntimeRetryDeferred("runtime retry is not due yet");
		    }
		    const key = runtimeAttemptKey(identity);
		    duplicate(runtime.attempts, key, "attempt");
		    const attempt = {
		      identity,
		      ordinal,
		      launchRequestId: p["launchRequestId"],
		      status: "reserved",
		      turn: null,
		      step: null,
		      outcome: null,
		      failure: null
		    };
		    const attempts = new Map(runtime.attempts).set(key, attempt);
		    const currentByTarget = new Map(runtime.currentByTarget).set(targetKey, { ...current, attemptId: identity.attemptId });
		    return projectionWith(state, { ...runtime, attempts, currentByTarget });
		  }
		  if (event.kind === "runtime/delivery-anchor-bound") {
		    if (event.author !== "system") throw new Error("runtime projection: delivery worktree anchor is host-authored");
		    const anchor = p;
		    const identity = validateRuntimeIdentity(anchor.identity);
		    const task = requireTask(state, identity.target);
		    const adopted = runtime.adoptedChains.get(event.chainId);
		    const current = runtime.currentByTarget.get(runtimeTargetKey(identity.target));
		    const attempt = runtime.attempts.get(runtimeAttemptKey(identity));
		    if (identity.target.kind !== "task" || task.assignee !== "d" || task.mode !== "execute" || adopted?.deliveryAnchorVersion !== 1 || task.sessionId !== identity.sessionId || task.status !== "ready" || !current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId || current.interruptionId || !attempt || attempt.status !== "reserved") {
		      throw new Error("runtime projection: delivery worktree anchor requires the current reserved V2 D attempt");
		    }
		    if (anchor.taskId !== task.id || anchor.chainId !== task.chainId) {
		      throw new Error("runtime projection: delivery worktree anchor task binding mismatch");
		    }
		    if ((task.reworkOfTaskId ?? null) !== anchor.sourceTaskId) {
		      throw new Error("runtime projection: delivery worktree anchor source delivery mismatch");
		    }
		    const sourceIssue = deliveryAnchorSourceIssue(state, task, anchor);
		    if (sourceIssue) throw new Error("runtime projection: " + sourceIssue);
		    const approvedBindings = (() => {
		      const active = state.contracts?.active.get(task.chainId);
		      const policy = active ? state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`) : void 0;
		      return policy ? approvedRepoBindings(policy.body) : [];
		    })();
		    const existingAnchors = deliveryAnchorsForTask(runtime, task.id);
		    const sameRepo = existingAnchors.find((existing) => existing.repoDir === anchor.repoDir);
		    if (sameRepo && sameRepo.identity.sessionId === anchor.identity.sessionId) {
		      throw new Error(`runtime projection: [anchor-duplicate-for-repo]: delivery worktree anchors allow only one anchor per repository per D task (duplicate: ${anchor.repoDir}). Keep the existing anchor for this repository or bind a different approved repository, then retry.`);
		    }
		    if (sameRepo && canonicalDigest({ ...sameRepo, identity: anchor.identity }) !== canonicalDigest(anchor)) {
		      throw new Error(`runtime projection: [anchor-duplicate-for-repo]: the rotated session cannot rebind a different delivery worktree for the same repository (duplicate: ${anchor.repoDir}).`);
		    }
		    const repoOrder = new Map(approvedBindings.map((binding, index) => [binding.repoDir, index]));
		    const mergedAnchors = sameRepo ? existingAnchors.map((existing) => existing.repoDir === anchor.repoDir ? anchor : existing) : [...existingAnchors, anchor];
		    const orderedAnchors = [...mergedAnchors].sort((left, right) => (repoOrder.get(left.repoDir) ?? Number.MAX_SAFE_INTEGER) - (repoOrder.get(right.repoDir) ?? Number.MAX_SAFE_INTEGER));
		    const deliveryAnchors = new Map(runtime.deliveryAnchors).set(task.id, orderedAnchors);
		    return projectionWith(state, { ...runtime, deliveryAnchors });
		  }
		  if (event.kind === "runtime/attempt-started") {
		    const identity = validateRuntimeIdentity(p["identity"]);
		    const key = runtimeAttemptKey(identity);
		    const attempt = runtime.attempts.get(key);
		    if (!attempt || attempt.status !== "reserved") throw new Error("runtime projection: attempt start requires a reserved attempt");
		    if (identity.target.kind === "task") {
		      const task = requireTask(state, identity.target);
		      if (task.status !== "running") throw new Error("runtime projection: attempt-started requires task/claimed in the same batch");
		      const adopted = runtime.adoptedChains.get(task.chainId);
		      if (adopted?.deliveryAnchorVersion === 1 && task.assignee === "d" && task.mode === "execute") {
		        const approvedRepoDirs = resolveApprovedRepoBindings(state, task.chainId).map((binding) => binding.repoDir);
		        const issue = deliveryAnchorSetIssue({
		          anchors: deliveryAnchorsForTask(runtime, task.id),
		          chainId: task.chainId,
		          taskId: task.id,
		          approvedRepoDirs,
		          target: { kind: "task", chainId: task.chainId, taskId: task.id }
		        });
		        if (issue) {
		          throw new Error("runtime projection: D attempt-started requires its persisted delivery worktree anchor" + (issue.code === "anchor-missing-for-repo" ? `: ${issue.message}` : ""));
		        }
		      }
		    }
		    const attempts = new Map(runtime.attempts).set(key, {
		      ...attempt,
		      status: "active",
		      turn: p["turn"],
		      step: p["step"],
		      roleContextDigest: p["roleContextDigest"],
		      taskFactsDigest: p["taskFactsDigest"],
		      contractRefs: [...p["contractRefs"]],
		      ...p["reviewTarget"] === void 0 ? {} : { reviewTarget: structuredClone(p["reviewTarget"]) }
		    });
		    return projectionWith(state, { ...runtime, attempts });
		  }
		  if (event.kind === "runtime/attempt-ended") {
		    const identity = validateRuntimeIdentity(p["identity"]);
		    const key = runtimeAttemptKey(identity);
		    const attempt = runtime.attempts.get(key);
		    if (!attempt || attempt.status !== "active" && attempt.status !== "reserved") {
		      throw new Error("runtime projection: attempt end requires a live attempt");
		    }
		    const failure = p["failure"];
		    if (failure?.["blocker"]) {
		      const blocker = failure["blocker"];
		      const task = identity.target.kind === "task" ? state.tasks.get(identity.target.taskId) : void 0;
		      const current = runtime.currentByTarget.get(runtimeTargetKey(identity.target));
		      if (event.author !== "system" || !task || task.chainId !== event.chainId || task.assignee !== "dt" || task.mode !== "review-impl" || task.status !== "ready" || attempt.status !== "reserved" || current?.roundId !== identity.roundId || current.attemptId !== identity.attemptId || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(blocker.cwd)) {
		        throw new Error("runtime projection: OCR preflight blocker requires the current reserved DT attempt");
		      }
		    }
		    const attempts = new Map(runtime.attempts).set(key, {
		      ...attempt,
		      status: "settled",
		      outcome: p["outcome"],
		      failure: p["failure"]
		    });
		    return projectionWith(state, { ...runtime, attempts });
		  }
		  if (event.kind === "runtime/retry-scheduled") {
		    const target = validateRuntimeTarget(p["target"]);
		    const targetKey = runtimeTargetKey(target);
		    const current = runtime.currentByTarget.get(targetKey);
		    const roundId = p["roundId"];
		    const previousAttemptId = p["previousAttemptId"];
		    if (!current || current.roundId !== roundId || current.attemptId !== previousAttemptId || current.interruptionId) {
		      throw new Error("runtime projection: retry schedule is stale");
		    }
		    const previous = [...runtime.attempts.values()].find((attempt) => attempt.identity.attemptId === previousAttemptId && attempt.identity.roundId === roundId && sameTarget(attempt.identity.target, target));
		    if (!previous || previous.status !== "settled" || previous.outcome !== "failure") {
		      throw new Error("runtime projection: retry requires a settled failed attempt");
		    }
		    const nextOrdinal = p["nextOrdinal"];
		    const policy = runtime.rounds.get(roundId)?.policySnapshot;
		    if (!policy || nextOrdinal !== previous.ordinal + 1 || !Number.isSafeInteger(nextOrdinal) || nextOrdinal > policy.maxAttemptsPerRound) throw new Error("runtime projection: retry exceeds the adopted attempt budget");
		    const scheduleKey = JSON.stringify([targetKey, roundId, nextOrdinal]);
		    duplicate(runtime.retrySchedules, scheduleKey, "retry schedule");
		    const retrySchedules = new Map(runtime.retrySchedules).set(scheduleKey, {
		      target,
		      roundId,
		      previousAttemptId,
		      nextOrdinal,
		      notBefore: p["notBefore"],
		      causeRefs: [...p["causeRefs"]],
		      cancelled: false
		    });
		    const currentByTarget = new Map(runtime.currentByTarget).set(targetKey, { ...current, attemptId: null });
		    let next = projectionWith(state, { ...runtime, retrySchedules, currentByTarget });
		    if (target.kind === "task") {
		      const task = requireTask(state, target);
		      runtimeTaskStatusAllowed(task, ["running"], event.kind);
		      next = transitionTask2(next, task.id, event.kind);
		    }
		    return next;
		  }
		  if (event.kind === "runtime/retry-cancelled") {
		    const target = validateRuntimeTarget(p["target"]);
		    const targetKey = runtimeTargetKey(target);
		    const schedule = currentRuntimeRetry(runtime, target);
		    if (!schedule || schedule.roundId !== p["roundId"] || schedule.nextOrdinal !== p["scheduledOrdinal"] || schedule.cancelled) {
		      throw new Error("runtime projection: retry cancellation is stale");
		    }
		    const scheduleKey = JSON.stringify([targetKey, p["roundId"], p["scheduledOrdinal"]]);
		    const retrySchedules = new Map(runtime.retrySchedules).set(scheduleKey, { ...schedule, cancelled: true });
		    return projectionWith(state, { ...runtime, retrySchedules });
		  }
		  if (event.kind === "runtime/interrupted") {
		    const target = validateRuntimeTarget(p["target"]);
		    const targetKey = runtimeTargetKey(target);
		    const identity = p["identity"] === null ? null : validateRuntimeIdentity(p["identity"]);
		    if (identity && !sameTarget(identity.target, target)) throw new Error("runtime projection: interruption identity target mismatch");
		    const id = p["id"];
		    duplicate(runtime.interruptions, id, "interruption");
		    const interruption = {
		      id,
		      identity,
		      target,
		      code: p["code"],
		      category: p["category"],
		      source: p["source"],
		      confidence: p["confidence"],
		      detail: p["detail"],
		      evidenceRefs: [...p["evidenceRefs"]]
		    };
		    const interruptions = new Map(runtime.interruptions).set(id, interruption);
		    const current = runtime.currentByTarget.get(targetKey);
		    const retry = currentRuntimeRetry(runtime, target);
		    const cancelledRetryMatches = retry?.cancelled && retry.previousAttemptId === identity?.attemptId;
		    const currentMatches = !!current && (!identity ? true : current.roundId === identity.roundId && current.attemptId === identity.attemptId || current.roundId === identity.roundId && cancelledRetryMatches);
		    let nextRuntime = { ...runtime, interruptions };
		    let next = projectionWith(state, nextRuntime);
		    if (currentMatches && current) {
		      const currentByTarget = new Map(runtime.currentByTarget).set(targetKey, { ...current, interruptionId: id });
		      nextRuntime = { ...runtime, interruptions, currentByTarget };
		      next = projectionWith(state, nextRuntime);
		      if (target.kind === "task") {
		        const task = requireTask(state, target);
		        if (task.status === "running" || task.status === "ready") next = transitionTask2(next, task.id, event.kind);
		      }
		    }
		    return next;
		  }
		  if (event.kind === "runtime/continue-requested") {
		    const target = validateRuntimeTarget(p["target"]);
		    const targetKey = runtimeTargetKey(target);
		    const current = runtime.currentByTarget.get(targetKey);
		    if (!current || current.interruptionId !== p["expectedInterruptionId"]) {
		      throw new Error("runtime projection: continue request targets a stale interruption");
		    }
		    if (target.kind === "task") {
		      const task = requireTask(state, target);
		      if (task.status !== "interrupted") throw new Error("runtime projection: continue request cannot bypass a blocked or terminal task");
		    }
		    const requestId = p["requestId"];
		    duplicate(runtime.continueReceipts, requestId, "continue request");
		    const receipt = {
		      requestId,
		      target,
		      expectedInterruptionId: p["expectedInterruptionId"],
		      controlRef: p["controlRef"],
		      sourceKind: p["sourceKind"],
		      roundId: null,
		      qualityScope: [...p["qualityScope"] ?? []],
		      ...p["continuationNote"] === void 0 ? {} : { continuationNote: p["continuationNote"] },
		      ...p["quiescence"] === void 0 ? {} : { quiescence: validateContinueQuiescence(p["quiescence"]) }
		    };
		    const continueReceipts = new Map(runtime.continueReceipts).set(requestId, receipt);
		    return projectionWith(state, { ...runtime, continueReceipts });
		  }
		  if (event.kind === "runtime/tool-used") {
		    const identity = validateRuntimeIdentity(p["identity"]);
		    const current = runtime.currentByTarget.get(runtimeTargetKey(identity.target));
		    if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId) {
		      throw new Error("runtime projection: tool use is not bound to the current attempt");
		    }
		    const attempt = runtime.attempts.get(runtimeAttemptKey(identity));
		    if (!attempt || attempt.status !== "active") {
		      return state;
		    }
		    const use = {
		      callId: p["callId"],
		      tool: p["tool"],
		      signatureDigest: p["signatureDigest"],
		      contextDigest: p["contextDigest"],
		      counterClass: p["counterClass"],
		      ...p["dryRun"] === true ? { dryRun: true } : {}
		    };
		    const key = runtimeToolUseKey(identity, use.callId);
		    duplicate(runtime.toolUses, key, "tool call");
		    const toolUses = new Map(runtime.toolUses).set(key, { identity, use, recordedAt: event.at });
		    return projectionWith(state, { ...runtime, toolUses });
		  }
		  if (event.kind === "runtime/tool-result") {
		    const identity = validateRuntimeIdentity(p["identity"]);
		    const callId = p["callId"];
		    const useKey = runtimeToolUseKey(identity, callId);
		    if (!runtime.toolUses.has(useKey)) return state;
		    const result = {
		      callId,
		      stage: p["stage"],
		      outcome: p["outcome"],
		      stableCode: p["stableCode"],
		      evidenceRefs: [...p["evidenceRefs"]]
		    };
		    const resultKey = JSON.stringify([useKey, result.stage]);
		    duplicate(runtime.toolResults, resultKey, "tool result");
		    const toolResults = new Map(runtime.toolResults).set(resultKey, { identity, result });
		    return projectionWith(state, { ...runtime, toolResults });
		  }
		  if (event.kind === "runtime/tool-finalized") {
		    const identity = validateRuntimeIdentity(p["identity"]);
		    const callId = p["callId"];
		    const useKey = runtimeToolUseKey(identity, callId);
		    if (!runtime.toolResults.has(JSON.stringify([useKey, "dispatch"]))) {
		      return state;
		    }
		    const finalResult = p["finalResult"];
		    const result = {
		      callId,
		      stage: "final",
		      outcome: finalResult.outcome,
		      stableCode: finalResult.stableCode,
		      evidenceRefs: [...p["evidenceRefs"]]
		    };
		    const resultKey = JSON.stringify([useKey, "final"]);
		    duplicate(runtime.toolResults, resultKey, "final tool result");
		    const toolResults = new Map(runtime.toolResults).set(resultKey, { identity, result });
		    return projectionWith(state, { ...runtime, toolResults });
		  }
		  if (event.kind === "runtime/launch-prepared") {
		    const identity = validateRuntimeIdentity(p["identity"]);
		    const attempt = runtime.attempts.get(runtimeAttemptKey(identity));
		    if (!attempt || attempt.status !== "reserved" || attempt.launchRequestId !== p["launchRequestId"]) {
		      throw new Error("runtime projection: launch does not match a reserved attempt");
		    }
		    const launchRequestId = p["launchRequestId"];
		    duplicate(runtime.launches, launchRequestId, "launch request");
		    const launch = {
		      identity,
		      launchRequestId,
		      messageId: p["messageId"],
		      contentRef: p["contentRef"],
		      contentDigest: p["contentDigest"],
		      notBefore: p["notBefore"],
		      status: "prepared",
		      evidenceRefs: []
		    };
		    const launches = new Map(runtime.launches).set(launchRequestId, launch);
		    return projectionWith(state, { ...runtime, launches });
		  }
		  if (event.kind === "runtime/launch-observed") {
		    const launchRequestId = p["launchRequestId"];
		    const launch = runtime.launches.get(launchRequestId);
		    if (!launch) throw new Error("runtime projection: launch observation has no prepared launch");
		    const status = p["status"];
		    const order = ["prepared", "queued", "claimed", "activated"];
		    if (order.includes(launch.status) && order.includes(status) && order.indexOf(status) < order.indexOf(launch.status)) {
		      throw new Error("runtime projection: launch observation regressed");
		    }
		    if (launch.status === "rejected" || launch.status === "activated") {
		      if (launch.status !== status) throw new Error("runtime projection: launch observation changed a terminal state");
		    }
		    const launches = new Map(runtime.launches).set(launchRequestId, {
		      ...launch,
		      status,
		      evidenceRefs: [...p["evidenceRefs"]]
		    });
		    return projectionWith(state, { ...runtime, launches });
		  }
		  if (event.kind === "runtime/quality-extension-granted") {
		    const window2 = p["window"];
		    if (window2.chainId !== event.chainId) throw new Error("runtime projection: quality window chain mismatch");
		    duplicate(runtime.qualityWindows, window2.id, "quality window");
		    const qualityWindows = new Map(runtime.qualityWindows).set(window2.id, window2);
		    return projectionWith(state, { ...runtime, qualityWindows });
		  }
		  if (event.kind === "runtime/quality-run-bound") {
		    const identity = validateRuntimeIdentity(p["identity"]);
		    const runId = p["runId"];
		    if (identity.target.chainId !== event.chainId) throw new Error("runtime projection: quality run binding crosses chains");
		    const targetKey = runtimeTargetKey(identity.target);
		    const current = runtime.currentByTarget.get(targetKey);
		    const attempt = runtime.attempts.get(runtimeAttemptKey(identity));
		    if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId || !attempt || attempt.status !== "active") {
		      throw new Error("runtime projection: quality run binding requires the current active attempt");
		    }
		    duplicate(runtime.qualityRunBindings, runId, "quality run binding");
		    const windowIds = [...p["windowIds"]];
		    if (!windowIds.length || windowIds.some((id) => runtime.qualityWindows.get(id)?.chainId !== event.chainId)) {
		      throw new Error("runtime projection: quality run references an unknown or cross-chain window");
		    }
		    const binding = { runId, windowIds, identity };
		    const qualityRunBindings = new Map(runtime.qualityRunBindings).set(runId, binding);
		    return projectionWith(state, { ...runtime, qualityRunBindings });
		  }
		  if (event.kind === "runtime/dt-recheck-run-bound") {
		    const identity = validateRuntimeIdentity(p["identity"]);
		    const runId = p["runId"];
		    const reviewer = requireTask(state, identity.target);
		    const delivery = resolveDtDeliveryTask(state, reviewer);
		    const current = runtime.currentByTarget.get(runtimeTargetKey(identity.target));
		    const attempt = runtime.attempts.get(runtimeAttemptKey(identity));
		    const request = state.contracts?.pendingRuns.get(runId)?.request.request;
		    if (identity.target.chainId !== event.chainId || event.taskId !== reviewer.id || reviewer.sessionId !== identity.sessionId || !delivery || delivery.id !== p["deliveryTaskId"] || !current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId || current.interruptionId || !attempt || attempt.status !== "active" || !request || request.origin !== "dt-recheck" || request.taskId !== reviewer.id || request.chainId !== reviewer.chainId) {
		      throw new Error("runtime projection: DT recheck requires the current reviewer and completed delivery");
		    }
		    duplicate(runtime.dtRecheckRunBindings, runId, "DT recheck run binding");
		    if (runtime.qualityRunBindings.has(runId)) throw new Error("runtime projection: DT recheck cannot bind a GREEN run");
		    const dtRecheckRunBindings = new Map(runtime.dtRecheckRunBindings).set(runId, {
		      runId,
		      deliveryTaskId: delivery.id,
		      identity
		    });
		    return projectionWith(state, { ...runtime, dtRecheckRunBindings });
		  }
		  if (event.kind === "runtime/rework-bound") {
		    const reworkTaskId = p["reworkTaskId"];
		    const task = state.tasks.get(reworkTaskId);
		    if (!task || task.chainId !== event.chainId) throw new Error("runtime projection: rework binding references an unknown task");
		    const windowId = p["windowId"];
		    const window2 = runtime.qualityWindows.get(windowId);
		    if (!window2 || window2.chainId !== event.chainId) throw new Error("runtime projection: rework binding references an unknown window");
		    const reviewRootId = p["reviewRootId"];
		    duplicate(runtime.reworkBindings, reworkTaskId, "rework binding");
		    const reworkBindings = new Map(runtime.reworkBindings).set(reworkTaskId, { reworkTaskId, windowId, reviewRootId });
		    return projectionWith(state, { ...runtime, reworkBindings });
		  }
		  if (event.kind === "runtime/completion-intent") {
		    const identity = validateRuntimeIdentity(p["identity"]);
		    const current = runtime.currentByTarget.get(runtimeTargetKey(identity.target));
		    if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId) {
		      throw new Error("runtime projection: completion intent is not bound to the current attempt");
		    }
		    const requestId = p["requestId"];
		    duplicate(runtime.completionIntents, requestId, "completion intent");
		    const completionIntents = new Map(runtime.completionIntents).set(requestId, {
		      requestId,
		      identity,
		      actor: p["actor"],
		      contentRef: p["contentRef"],
		      digest: p["digest"],
		      contractRefs: [...p["contractRefs"]]
		    });
		    return projectionWith(state, { ...runtime, completionIntents });
		  }
		  if (event.kind === "runtime/finalization-pending") {
		    const completionRequestId = p["completionRequestId"];
		    const finalizationTarget = validateRuntimeTarget(p["target"]);
		    const completedTask = finalizationTarget.kind === "task" ? state.tasks.get(finalizationTarget.taskId) : void 0;
		    if (!runtime.completionIntents.has(completionRequestId) && !(completedTask && completedTask.status === "done")) {
		      throw new Error("runtime projection: finalization requires a completion intent or a completed task");
		    }
		    const operationKey = p["operationKey"];
		    duplicate(runtime.finalization, operationKey, "finalization operation");
		    const finalization = new Map(runtime.finalization).set(operationKey, {
		      operationKey,
		      completionRequestId,
		      kind: p["kind"],
		      target: finalizationTarget,
		      evidenceRefs: [...p["evidenceRefs"]],
		      result: "pending"
		    });
		    return projectionWith(state, { ...runtime, finalization });
		  }
		  if (event.kind === "runtime/finalization-settled") {
		    const operationKey = p["operationKey"];
		    const prior = runtime.finalization.get(operationKey);
		    if (!prior) throw new Error("runtime projection: unknown finalization operation");
		    if (prior.result !== "pending" && prior.result !== p["result"]) throw new Error("runtime projection: finalization result changed after settlement");
		    const finalization = new Map(runtime.finalization).set(operationKey, {
		      ...prior,
		      result: p["result"],
		      evidenceRefs: [...p["evidenceRefs"]]
		    });
		    return projectionWith(state, { ...runtime, finalization });
		  }
		  throw new Error("runtime projection: unhandled event " + event.kind);
		}

		// src/domain/acceptance-projection.ts
		function emptyAcceptanceIndex() {
		  return {
		    candidates: /* @__PURE__ */ new Map(),
		    drafts: /* @__PURE__ */ new Map(),
		    acceptances: /* @__PURE__ */ new Map(),
		    batches: /* @__PURE__ */ new Map(),
		    confirmations: /* @__PURE__ */ new Map()
		  };
		}
		function record2(value) {
		  return typeof value === "object" && value !== null && !Array.isArray(value);
		}
		function requireText(value, label) {
		  if (typeof value !== "string" || !value.trim()) {
		    throw new Error("acceptance projection: " + label + " must be a non-empty string");
		  }
		  return value;
		}
		function requireRound(value) {
		  if (!Number.isSafeInteger(value) || value < 1) {
		    throw new Error("acceptance projection: round must be a positive integer");
		  }
		  return value;
		}
		function readCandidate(value) {
		  if (!record2(value)) throw new Error("acceptance projection: malformed candidate");
		  const scenarios = value["scenarios"];
		  if (!Array.isArray(scenarios)) throw new Error("acceptance projection: candidate scenarios must be an array");
		  return {
		    chainId: requireText(value["chainId"], "candidate.chainId"),
		    round: requireRound(value["round"]),
		    candidateDigest: requireText(value["candidateDigest"], "candidate.candidateDigest"),
		    finalDTaskId: requireText(value["finalDTaskId"], "candidate.finalDTaskId"),
		    dtReviewTaskId: requireText(value["dtReviewTaskId"], "candidate.dtReviewTaskId"),
		    ...typeof value["codeDigest"] === "string" && value["codeDigest"].trim() ? { codeDigest: value["codeDigest"] } : {},
		    contractRefs: Array.isArray(value["contractRefs"]) ? value["contractRefs"].filter((ref) => typeof ref === "string") : [],
		    scenarios: scenarios.map((scenario) => {
		      if (!record2(scenario)) throw new Error("acceptance projection: malformed scenario");
		      return {
		        ref: requireText(scenario["ref"], "scenario.ref"),
		        expected: requireText(scenario["expected"], "scenario.expected"),
		        operation: requireText(scenario["operation"], "scenario.operation"),
		        mandatory: scenario["mandatory"] === true
		      };
		    })
		  };
		}
		function readHumanSource(value) {
		  if (!record2(value) || typeof value["actionDigest"] !== "string" || !/^[a-f0-9]{64}$/i.test(value["actionDigest"])) {
		    throw new Error("acceptance projection: malformed human source proof");
		  }
		  if (value["kind"] === "userQuestions" && typeof value["questionId"] === "string" && typeof value["selected"] === "string") {
		    return {
		      kind: "userQuestions",
		      questionId: value["questionId"],
		      selected: value["selected"],
		      actionDigest: value["actionDigest"]
		    };
		  }
		  if (value["kind"] === "host-connection" && typeof value["peerId"] === "string" && typeof value["requestId"] === "string") {
		    return {
		      kind: "host-connection",
		      peerId: requireText(value["peerId"], "source.peerId"),
		      requestId: requireText(value["requestId"], "source.requestId"),
		      actionDigest: value["actionDigest"]
		    };
		  }
		  throw new Error("acceptance projection: malformed human source proof");
		}
		function readDraft(value) {
		  if (!record2(value)) throw new Error("acceptance projection: malformed draft");
		  const results = value["results"];
		  return {
		    chainId: requireText(value["chainId"], "draft.chainId"),
		    round: requireRound(value["round"]),
		    candidateDigest: requireText(value["candidateDigest"], "draft.candidateDigest"),
		    notes: Array.isArray(value["notes"]) ? value["notes"].filter((note) => typeof note === "string") : [],
		    issues: Array.isArray(value["issues"]) ? value["issues"].flatMap((issue) => record2(issue) && typeof issue["ref"] === "string" && typeof issue["detail"] === "string" ? [{ ref: issue["ref"], detail: issue["detail"] }] : []) : [],
		    results: Array.isArray(results) ? results : [],
		    updatedAt: typeof value["updatedAt"] === "number" ? value["updatedAt"] : 0
		  };
		}
		function readBatch(value) {
		  if (!record2(value)) throw new Error("acceptance projection: malformed batch");
		  const issues = value["issues"];
		  if (!Array.isArray(issues)) throw new Error("acceptance projection: batch issues must be an array");
		  return {
		    batchId: requireText(value["batchId"], "batch.batchId"),
		    chainId: requireText(value["chainId"], "batch.chainId"),
		    round: requireRound(value["round"]),
		    candidateDigest: requireText(value["candidateDigest"], "batch.candidateDigest"),
		    issues: issues.map((issue) => {
		      if (!record2(issue)) throw new Error("acceptance projection: malformed batch issue");
		      return {
		        ref: requireText(issue["ref"], "issue.ref"),
		        detail: requireText(issue["detail"], "issue.detail")
		      };
		    }),
		    reworkTaskId: requireText(value["reworkTaskId"], "batch.reworkTaskId"),
		    reReviewTaskId: requireText(value["reReviewTaskId"], "batch.reReviewTaskId"),
		    submittedBy: requireText(value["submittedBy"], "batch.submittedBy"),
		    submittedAt: typeof value["submittedAt"] === "number" ? value["submittedAt"] : 0,
		    ...value["source"] === void 0 ? {} : { source: readHumanSource(value["source"]) },
		    // A batch is closed when the rework it created was accepted again.
		    closedAt: typeof value["closedAt"] === "number" ? value["closedAt"] : null
		  };
		}
		function readAcceptance(value) {
		  if (!record2(value)) throw new Error("acceptance projection: malformed acceptance");
		  const results = value["results"];
		  if (!Array.isArray(results)) throw new Error("acceptance projection: acceptance results must be an array");
		  return {
		    chainId: requireText(value["chainId"], "acceptance.chainId"),
		    round: requireRound(value["round"]),
		    candidateDigest: requireText(value["candidateDigest"], "acceptance.candidateDigest"),
		    results,
		    acceptedBy: requireText(value["acceptedBy"], "acceptance.acceptedBy"),
		    acceptedAt: typeof value["acceptedAt"] === "number" ? value["acceptedAt"] : 0,
		    ...value["source"] === void 0 ? {} : { source: readHumanSource(value["source"]) }
		  };
		}
		function applyAcceptanceEvent(index, event) {
		  const next = index ? {
		    candidates: new Map(index.candidates),
		    drafts: new Map(index.drafts),
		    acceptances: new Map(index.acceptances),
		    batches: new Map(index.batches),
		    confirmations: new Map(index.confirmations ?? [])
		  } : emptyAcceptanceIndex();
		  const payload = event.payload ?? {};
		  switch (event.kind) {
		    case "acceptance/requested": {
		      const candidate = readCandidate(payload["candidate"]);
		      const prior = next.candidates.get(event.chainId);
		      if (prior && candidate.round < prior.round) {
		        throw new Error("acceptance projection: candidate round rollback");
		      }
		      if (prior && candidate.round === prior.round && (candidate.candidateDigest !== prior.candidateDigest || JSON.stringify(candidate) !== JSON.stringify(prior))) {
		        throw new Error("acceptance projection: conflicting candidate in the same round");
		      }
		      next.candidates.set(event.chainId, candidate);
		      break;
		    }
		    case "acceptance/draft-saved": {
		      next.drafts.set(event.chainId, readDraft(payload["draft"]));
		      break;
		    }
		    case "acceptance/submitted":
		    case "acceptance/failed": {
		      if (!isHumanAcceptanceActor(event.author)) {
		        throw new Error("acceptance projection: an acceptance submission requires a verified human actor");
		      }
		      const batch = readBatch(payload["batch"]);
		      const prior = next.batches.get(event.chainId) ?? [];
		      if (prior.some((existing) => existing.batchId === batch.batchId)) {
		        if (canonicalBatchDigest(prior.find((existing) => existing.batchId === batch.batchId)) === canonicalBatchDigest(batch)) {
		          break;
		        }
		        throw new Error("acceptance projection: a batch replay does not match the persisted batch");
		      }
		      next.batches.set(event.chainId, [...prior, batch]);
		      break;
		    }
		    case "acceptance/confirmation-granted": {
		      if (!isHumanAcceptanceActor(event.author)) {
		        throw new Error("acceptance projection: a confirmation requires a verified human actor");
		      }
		      const chainId = String(payload["chainId"] ?? event.chainId);
		      const round = Number(payload["round"]);
		      const candidateDigest = String(payload["candidateDigest"] ?? "");
		      const confirmation = String(payload["confirmation"] ?? "");
		      if (!Number.isSafeInteger(round) || !candidateDigest || !confirmation) {
		        throw new Error("acceptance projection: a confirmation needs a round, a candidate and a value");
		      }
		      const source = payload["source"] === void 0 ? void 0 : readHumanSource(payload["source"]);
		      const prior = next.confirmations?.get(chainId) ?? [];
		      next.confirmations = new Map(next.confirmations ?? []);
		      next.confirmations.set(chainId, [...prior, {
		        chainId,
		        round,
		        candidateDigest,
		        confirmation,
		        ...source ? { source } : {}
		      }]);
		      break;
		    }
		    case "acceptance/batch-closed": {
		      const batchId = String(payload["batchId"] ?? "");
		      const prior = next.batches.get(event.chainId) ?? [];
		      const batch = prior.find((existing) => existing.batchId === batchId);
		      if (!batch) throw new Error("acceptance projection: a batch close references an unknown batch");
		      if (batch.closedAt !== void 0 && batch.closedAt !== null) {
		        break;
		      }
		      const closedAt = Number(payload["closedAt"]);
		      if (!Number.isFinite(closedAt)) throw new Error("acceptance projection: a batch close needs a closedAt");
		      next.batches.set(event.chainId, prior.map((existing) => existing.batchId === batchId ? { ...existing, closedAt } : existing));
		      break;
		    }
		    case "acceptance/passed": {
		      if (!isHumanAcceptanceActor(event.author)) {
		        throw new Error("acceptance projection: an acceptance requires a verified human actor");
		      }
		      const acceptance = readAcceptance(payload["acceptance"]);
		      const candidate = next.candidates.get(event.chainId);
		      if (!candidate) {
		        throw new Error("acceptance projection: an acceptance requires a requested candidate");
		      }
		      if (candidate.candidateDigest !== acceptance.candidateDigest || candidate.round !== acceptance.round) {
		        throw new Error("acceptance projection: the acceptance does not match the current candidate");
		      }
		      next.acceptances.set(event.chainId, acceptance);
		      break;
		    }
		    default:
		      break;
		  }
		  return next;
		}
		function canonicalBatchDigest(batch) {
		  return JSON.stringify({
		    batchId: batch.batchId,
		    round: batch.round,
		    candidateDigest: batch.candidateDigest,
		    issues: batch.issues.map((issue) => [issue.ref, issue.detail]),
		    reworkTaskId: batch.reworkTaskId,
		    reReviewTaskId: batch.reReviewTaskId,
		    source: batch.source ?? null
		  });
		}

		// src/domain/runtime-ocr-condition.ts
		function matchesPersistedOcrCondition(state, task, block, condition) {
		  try {
		    if (!condition || typeof condition !== "object" || Object.keys(condition).sort().join(",") !== "binPath,binding,checkedAt,kind,version" || condition.kind !== "ocr-preflight-available" || typeof condition.version !== "string" || !condition.version.trim() || typeof condition.binPath !== "string" || !condition.binPath.trim() || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
		    const binding = condition.binding;
		    if (!binding || typeof binding !== "object" || Object.keys(binding).sort().join(",") !== "blockedSeq,cwd,endedSeq,factsDigest,identity" || typeof binding.cwd !== "string" || !binding.cwd.trim() || typeof binding.factsDigest !== "string" || !/^[a-f0-9]{64}$/.test(binding.factsDigest) || !Number.isSafeInteger(binding.endedSeq) || !Number.isSafeInteger(binding.blockedSeq) || binding.blockedSeq !== block.seq || binding.endedSeq + 1 !== block.seq) return false;
		    const identity = validateRuntimeIdentity(binding.identity);
		    if (identity.target.kind !== "task" || identity.target.chainId !== task.chainId || identity.target.taskId !== task.id || task.status !== "blocked" || task.assignee !== "dt" || task.mode !== "review-impl") return false;
		    const chain = state.chains.get(task.chainId);
		    const ended = state.events.find((event) => event.seq === binding.endedSeq);
		    const failure = ended?.payload["failure"];
		    const blocker = failure?.["blocker"];
		    if (!chain || block.kind !== "task/blocked" || block.author !== "system" || block.taskId !== task.id || block.chainId !== task.chainId || ended?.kind !== "runtime/attempt-ended" || ended.author !== "system" || ended.taskId !== task.id || ended.chainId !== task.chainId || ended.payload["outcome"] !== "failure" || canonicalDigest(ended.payload["identity"]) !== canonicalDigest(identity) || failure?.["code"] !== "real-blocker" || failure["category"] !== "environment-unavailable" || blocker?.["kind"] !== "ocr-preflight-unavailable" || blocker["cwd"] !== binding.cwd) return false;
		    const current = state.runtime.currentByTarget.get(runtimeTargetKey(identity.target));
		    const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
		    if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId || !attempt || attempt.status !== "settled" || attempt.outcome !== "failure") return false;
		    const parent = (task.parents ?? []).map((id) => state.tasks.get(id)).find((item) => item?.assignee === "d" && item.mode === "execute");
		    const card = chain.specCardId ? state.specCards.get(chain.specCardId) : null;
		    return canonicalDigest({ task, chain, parent: parent ?? null, card: card ?? null, ended, block, current, attempt, cwd: binding.cwd }) === binding.factsDigest;
		  } catch {
		    return false;
		  }
		}

		// src/domain/runtime-stale-condition.ts
		function matchesPersistedStaleReclaimCondition(state, task, block, condition) {
		  try {
		    if (!condition || typeof condition !== "object" || Object.keys(condition).sort().join(",") !== "binding,checkedAt,kind" || condition.kind !== "runtime-stale-reclaimed" || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
		    const binding = condition.binding;
		    if (!binding || typeof binding !== "object" || Object.keys(binding).sort().join(",") !== "blockSeq,identity,reasonDigest" || !Number.isSafeInteger(binding.blockSeq) || binding.blockSeq !== block.seq || typeof binding.reasonDigest !== "string" || !/^[a-f0-9]{64}$/.test(binding.reasonDigest)) return false;
		    const reason = block.payload["reason"];
		    if (typeof reason !== "string" || !reason.startsWith("stale-reclaim:") || canonicalDigest(reason) !== binding.reasonDigest) return false;
		    const identity = validateRuntimeIdentity(binding.identity);
		    if (identity.target.kind !== "task" || identity.target.chainId !== task.chainId || identity.target.taskId !== task.id || task.status !== "blocked") return false;
		    const current = state.runtime.currentByTarget.get(runtimeTargetKey(identity.target));
		    const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
		    if (!current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId || current.interruptionId || !attempt || attempt.status !== "settled") return false;
		    const blockEpoch = block.payload["blockEpoch"];
		    if (!blockEpoch || typeof blockEpoch !== "object") return false;
		    const epochIdentity = blockEpoch["identity"];
		    return canonicalDigest(epochIdentity) === canonicalDigest(identity);
		  } catch {
		    return false;
		  }
		}

		// src/domain/runtime-environment-condition.ts
		function matchesPersistedEnvironmentCondition(task, block, condition) {
		  try {
		    const reason = block.payload["reason"];
		    const epoch = block.payload["blockEpoch"];
		    return condition.kind === "runtime-environment-continue-requested" && Object.keys(condition).sort().join(",") === "binding,checkedAt,kind" && Object.keys(condition.binding).sort().join(",") === "blockSeq,identity,reasonDigest" && Number.isSafeInteger(condition.checkedAt) && condition.checkedAt > 0 && block.kind === "task/blocked" && block.author === "system" && block.taskId === task.id && block.chainId === task.chainId && task.status === "blocked" && typeof reason === "string" && /^(runner-interrupted|model-unavailable):/.test(reason) && condition.binding.blockSeq === block.seq && condition.binding.reasonDigest === canonicalDigest(reason) && !!epoch && canonicalDigest(epoch["identity"]) === canonicalDigest(condition.binding.identity);
		  } catch {
		    return false;
		  }
		}

		// src/domain/runtime-checklist-condition.ts
		var CONDITION_KEYS = "binding,checkedAt,kind";
		var BINDING_KEYS = "blockSeq,handoffDigest,reasonDigest";
		function matchesPersistedChecklistCondition(state, task, block, condition) {
		  try {
		    if (!condition || typeof condition !== "object" || Object.keys(condition).sort().join(",") !== CONDITION_KEYS || condition.kind !== "runtime-checklist-recheck-resolved" || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
		    const binding = condition.binding;
		    if (!binding || typeof binding !== "object" || Object.keys(binding).sort().join(",") !== BINDING_KEYS.split(",").sort().join(",") || !Number.isSafeInteger(binding["blockSeq"]) || binding["blockSeq"] !== block.seq || typeof binding["reasonDigest"] !== "string" || !/^[a-f0-9]{64}$/.test(String(binding["reasonDigest"])) || typeof binding["handoffDigest"] !== "string" || !/^[a-f0-9]{64}$/.test(String(binding["handoffDigest"]))) return false;
		    const reason = block.payload["reason"];
		    if (block.kind !== "task/blocked" || block.author !== "system" || block.taskId !== task.id || block.chainId !== task.chainId || task.status !== "blocked" || task.chainId !== block.chainId) return false;
		    if (typeof reason !== "string" || !reason.trim() || canonicalDigest(reason) !== binding["reasonDigest"]) return false;
		    const rejected = block.payload["rejectedHandoff"];
		    const recovered = [...state.events].reverse().find((value) => value.taskId === task.id && value.kind === "task/blocked-completion-input")?.payload?.["handoff"];
		    const handoff = rejected && typeof rejected === "object" ? rejected : recovered && typeof recovered === "object" ? recovered : state.handoffs.get(task.id);
		    if (!handoff || canonicalDigest(handoff) !== binding["handoffDigest"]) return false;
		    return true;
		  } catch {
		    return false;
		  }
		}

		// src/domain/runtime-review-conclusion-condition.ts
		var CONDITION_KEYS2 = "binding,checkedAt,kind";
		var BINDING_KEYS2 = "blockSeq,reasonDigest";
		var METHOD_REVISION_BLOCK_REASON = /^contract-v2 method-revision-required:/;
		var LEGACY_REVIEW_CONCLUSION_BLOCK_REASON = "contract-v2 active references or GREEN evidence changed before completed";
		function isReviewConclusionVoidBlockReason(reason) {
		  return METHOD_REVISION_BLOCK_REASON.test(reason) || reason === LEGACY_REVIEW_CONCLUSION_BLOCK_REASON;
		}
		function hasSignedMethodRevisionCode(block) {
		  const fact = block.payload["failureFact"];
		  return !!fact && typeof fact === "object" && !Array.isArray(fact) && fact["code"] === "method-revision-required";
		}
		function isTerminalReviewKind(kind) {
		  return kind === "review/passed" || kind === "review/failed" || kind === "review/gave-up" || kind === "review/waived";
		}
		function matchesPersistedReviewConclusionCondition(task, block, condition) {
		  try {
		    if (!condition || typeof condition !== "object" || Object.keys(condition).sort().join(",") !== CONDITION_KEYS2 || condition.kind !== "runtime-review-conclusion-void" || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
		    const binding = condition.binding;
		    if (!binding || typeof binding !== "object" || Object.keys(binding).sort().join(",") !== BINDING_KEYS2.split(",").sort().join(",") || !Number.isSafeInteger(binding["blockSeq"]) || binding["blockSeq"] !== block.seq || typeof binding["reasonDigest"] !== "string" || !/^[a-f0-9]{64}$/.test(String(binding["reasonDigest"]))) return false;
		    const reason = block.payload["reason"];
		    if (block.kind !== "task/blocked" || block.author !== "system" || block.taskId !== task.id || block.chainId !== task.chainId || task.status !== "blocked" || task.chainId !== block.chainId) return false;
		    if (typeof reason !== "string" || !isReviewConclusionVoidBlockReason(reason) && !hasSignedMethodRevisionCode(block) || canonicalDigest(reason) !== binding["reasonDigest"]) return false;
		    return true;
		  } catch {
		    return false;
		  }
		}
		function currentReviewEvents(events, chainId, taskId) {
		  const invalidated = /* @__PURE__ */ new Set();
		  let provisional = [];
		  let blockedReviews = [];
		  let terminal = false;
		  let block;
		  for (const event of events) {
		    if (event.chainId !== chainId || event.taskId !== taskId) continue;
		    if (event.kind === "contract/review-recorded") provisional.push(event);
		    if (event.kind === "task/completed" || isTerminalReviewKind(event.kind)) terminal = true;
		    if (event.kind === "task/blocked") {
		      block = event;
		      blockedReviews = [...provisional];
		    }
		    if (event.kind !== "task/unblocked" || event.author !== "system" || !block || terminal) continue;
		    const receipt = event.payload["runtimeDisposition"];
		    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) continue;
		    const value = receipt;
		    const epoch = block.payload["blockEpoch"];
		    if (!epoch || typeof epoch !== "object" || Array.isArray(epoch)) continue;
		    const blockEpochId = epoch["id"];
		    const target = value["target"];
		    if (!target || typeof target !== "object" || Array.isArray(target)) continue;
		    const bound = target;
		    const condition = value["condition"];
		    if (typeof blockEpochId !== "string" || !blockEpochId || value["taskId"] !== taskId || value["blockEpochId"] !== blockEpochId || value["expectedBlockEpochId"] !== blockEpochId || event.payload["blockEpochId"] !== blockEpochId || value["disposition"] !== "continue" || bound["kind"] !== "task" || bound["taskId"] !== taskId || bound["chainId"] !== chainId || value["blockedSeq"] !== block.seq || event.payload["blockedSeq"] !== block.seq || !matchesPersistedReviewConclusionCondition({ id: taskId, chainId, status: "blocked" }, block, condition)) continue;
		    try {
		      if (typeof value["requestId"] !== "string" || !value["requestId"] || typeof value["peerId"] !== "string" || !value["peerId"] || typeof value["ownerSessionId"] !== "string" || !value["ownerSessionId"] || value["controlRef"] !== `blocked-disposition:${value["requestId"]}` || typeof value["reason"] !== "string" || event.payload["reason"] !== value["reason"] || value["reasonDigest"] !== canonicalDigest(value["reason"]) || value["actionDigest"] !== canonicalDigest({
		        requestId: value["requestId"],
		        target,
		        blockEpochId,
		        disposition: value["disposition"],
		        reason: value["reason"],
		        peerId: value["peerId"]
		      }) || value["quiescenceDigest"] !== canonicalDigest(value["quiescence"])) continue;
		    } catch {
		      continue;
		    }
		    if (provisional.length === 0 || provisional.length !== blockedReviews.length || provisional.some((candidate, index) => candidate !== blockedReviews[index])) continue;
		    const review = provisional[0].payload["review"];
		    if (!review || typeof review !== "object" || Array.isArray(review) || review["reviewTaskId"] !== taskId || review["reasonKind"] !== "method-revision") continue;
		    try {
		      const digest3 = canonicalDigest(review);
		      if (provisional.some((candidate) => canonicalDigest(candidate.payload["review"]) !== digest3)) continue;
		    } catch {
		      continue;
		    }
		    for (const candidate of provisional) invalidated.add(candidate);
		    provisional = [];
		  }
		  return events.filter((event) => !invalidated.has(event));
		}

		// src/domain/block-recovery.ts
		var BUDGET_REASON = /^(retry-exhausted|gave_up|infra-retry-exhausted):/;
		var ENVIRONMENT_ADAPTER_CODES = /* @__PURE__ */ new Set(["runner-interrupted", "model-unavailable"]);
		var CHECKLIST_RECHECK_CODES = /* @__PURE__ */ new Set(["checklist-rework-review-invalid", "checklist-recheck-required"]);
		var GATE_BOUNCED_REASON = /gate bounced/;
		function classifyBlockRecovery(reason, author) {
		  if (author !== "system") return "runtime-author-disposition-release";
		  if (reason.startsWith("stale-reclaim:")) return "runtime-stale-reclaimed";
		  if (/^(runner-interrupted|model-unavailable):/.test(reason)) return "runtime-environment-continue-requested";
		  if (/^checklist-/.test(reason)) return "runtime-checklist-recheck-resolved";
		  if (isReviewConclusionVoidBlockReason(reason)) return "runtime-review-conclusion-void";
		  if (BUDGET_REASON.test(reason) || GATE_BOUNCED_REASON.test(reason)) return "runtime-budget-window-release";
		  return "unsupported";
		}
		function classifyRecoveryFact(code, reason, author) {
		  if (author !== "system") return "runtime-author-disposition-release";
		  if (code === "revision-approval-required" || code === "tdd-plan-review-required" || code === "protocol-violation-exhausted") {
		    return "runtime-author-disposition-release";
		  }
		  if (code === "method-revision-required") return "runtime-review-conclusion-void";
		  if (code === "green-failure-budget-exhausted" || BUDGET_REASON.test(reason) || GATE_BOUNCED_REASON.test(reason)) {
		    return "runtime-budget-window-release";
		  }
		  if (ENVIRONMENT_ADAPTER_CODES.has(code)) return "runtime-environment-continue-requested";
		  if (code === "stale-reclaim") return "runtime-stale-reclaimed";
		  if (CHECKLIST_RECHECK_CODES.has(code)) return "runtime-checklist-recheck-resolved";
		  return classifyBlockRecovery(reason, author);
		}
		function pendingRevisionsFromEvents(events) {
		  const requested = /* @__PURE__ */ new Map();
		  for (const event of events) {
		    if (event.kind === "contract/revision-requested") {
		      const candidate = event.payload["candidate"];
		      if (!isPlainRecord3(candidate)) continue;
		      const id = candidate["id"];
		      const taskId = candidate["requestingTaskId"];
		      const ref = candidate["ref"];
		      if (typeof id !== "string" || !id || typeof taskId !== "string" || taskId !== event.taskId || !isPlainRecord3(ref) || ref["id"] !== id || typeof ref["digest"] !== "string") continue;
		      if (!requested.has(id)) {
		        requested.set(id, { candidateId: id, candidateDigest: ref["digest"], chainId: event.chainId, taskId });
		      }
		      continue;
		    }
		    if (event.kind === "contract/recovery-checkpoint") {
		      const checkpoint = event.payload["checkpoint"];
		      if (!isPlainRecord3(checkpoint) || checkpoint["step"] === "requested") continue;
		      const requestId = checkpoint["requestId"];
		      if (typeof requestId === "string" && requestId.startsWith("revision:")) {
		        requested.delete(requestId.slice("revision:".length));
		      }
		    }
		  }
		  return [...requested.values()];
		}
		function isPlainRecord3(value) {
		  return typeof value === "object" && value !== null && !Array.isArray(value);
		}
		var pendingRevisionCache = /* @__PURE__ */ new WeakMap();
		function pendingRevisions(state) {
		  const cached = pendingRevisionCache.get(state.events);
		  const lastSeq = state.events.at(-1)?.seq ?? -1;
		  if (cached && cached.length === state.events.length && cached.lastSeq === lastSeq) return cached.facts;
		  const facts = pendingRevisionsFromEvents(state.events);
		  pendingRevisionCache.set(state.events, { length: state.events.length, lastSeq, facts });
		  return facts;
		}
		function pendingRevision(state, task) {
		  if (task.status !== "blocked" || task.assignee !== "d" || task.mode !== "execute") return null;
		  return pendingRevisions(state).find((request) => request.chainId === task.chainId && request.taskId === task.id)?.candidateId ?? null;
		}
		function pendingRevisionFacts(state, chainId, taskId) {
		  const facts = pendingRevisions(state);
		  if (chainId === void 0 && taskId === void 0) return facts;
		  return facts.filter((request) => (chainId === void 0 || request.chainId === chainId) && (taskId === void 0 || request.taskId === taskId));
		}
		function recoveryAdapter(state, task, block) {
		  if (pendingRevision(state, task)) return "unsupported";
		  const fact = block.payload["failureFact"];
		  const record3 = fact && typeof fact === "object" && !Array.isArray(fact) ? fact : null;
		  const code = typeof record3?.["code"] === "string" ? record3["code"] : "";
		  const kind = record3 && typeof code === "string" && code ? classifyRecoveryFact(code, String(block.payload["reason"] ?? ""), block.author) : classifyBlockRecovery(String(block.payload["reason"] ?? ""), block.author);
		  const epoch = block.payload.blockEpoch;
		  if (kind === "runtime-stale-reclaimed" && !epoch?.identity) return "unsupported";
		  if (kind !== "unsupported" || task.assignee !== "dt" || task.mode !== "review-impl") return kind;
		  const ended = state.events.findLast((event) => event.seq === block.seq - 1);
		  const failure = ended?.payload.failure;
		  return ended?.kind === "runtime/attempt-ended" && ended.taskId === task.id && ended.chainId === task.chainId && ended.author === "system" && failure?.blocker?.kind === "ocr-preflight-unavailable" ? "ocr-preflight-available" : "unsupported";
		}

		// src/domain/runtime-author-release-condition.ts
		var CONDITION_KEYS3 = "binding,checkedAt,kind";
		var BINDING_KEYS3 = "blockSeq,reasonDigest";
		function bindingMatches(block, condition) {
		  const binding = condition.binding;
		  if (!binding || typeof binding !== "object" || Object.keys(binding).sort().join(",") !== BINDING_KEYS3.split(",").sort().join(",") || !Number.isSafeInteger(binding["blockSeq"]) || binding["blockSeq"] !== block.seq || typeof binding["reasonDigest"] !== "string" || !/^[a-f0-9]{64}$/.test(String(binding["reasonDigest"]))) return false;
		  const reason = block.payload["reason"];
		  return typeof reason === "string" && canonicalDigest(reason) === binding["reasonDigest"];
		}
		function blockMatches(task, block) {
		  return block.kind === "task/blocked" && block.taskId === task.id && block.chainId === task.chainId && task.status === "blocked" && task.chainId === block.chainId;
		}
		function blockRecoveryKind(block) {
		  const fact = block.payload["failureFact"];
		  const code = fact && typeof fact === "object" && !Array.isArray(fact) ? fact["code"] : void 0;
		  return classifyRecoveryFact(
		    typeof code === "string" ? code : "",
		    String(block.payload["reason"] ?? ""),
		    block.author
		  );
		}
		function matchesPersistedAuthorDispositionCondition(task, block, condition) {
		  try {
		    if (!condition || typeof condition !== "object" || Object.keys(condition).sort().join(",") !== CONDITION_KEYS3 || condition.kind !== "runtime-author-disposition-release" || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
		    if (!blockMatches(task, block)) return false;
		    if (blockRecoveryKind(block) !== "runtime-author-disposition-release") return false;
		    return bindingMatches(block, condition);
		  } catch {
		    return false;
		  }
		}
		function matchesPersistedBudgetWindowCondition(task, block, condition) {
		  try {
		    if (!condition || typeof condition !== "object" || Object.keys(condition).sort().join(",") !== CONDITION_KEYS3 || condition.kind !== "runtime-budget-window-release" || !Number.isSafeInteger(condition.checkedAt) || condition.checkedAt <= 0) return false;
		    if (!blockMatches(task, block)) return false;
		    if (blockRecoveryKind(block) !== "runtime-budget-window-release") return false;
		    return bindingMatches(block, condition);
		  } catch {
		    return false;
		  }
		}

		// src/domain/session-rotation.ts
		function nextRotatedSessionId(task) {
		  const next = (task.sessionRotations ?? 0) + 1;
		  return `kbn-${task.id}-r${next}`;
		}

		// src/domain/projection.ts
		function isTddPlanEnvelope(value) {
		  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
		  const plan = value;
		  return plan["version"] === 1 && (plan["mode"] === "tdd" || plan["mode"] === "unavailable");
		}
		function isRecord(value) {
		  return typeof value === "object" && value !== null && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
		}
		function assertPublicationEnvelope(state, ev, contractEvent) {
		  if (contractEvent.type === "contract/publication-checkpoint") {
		    const publication2 = contractEvent.publication;
		    for (const prior of state.events) {
		      if (prior.kind !== "contract/publication-checkpoint") continue;
		      const priorPublication = isRecord(prior.payload) ? prior.payload["publication"] : null;
		      if (!isRecord(priorPublication) || priorPublication["requestId"] !== publication2.requestId) continue;
		      if (prior.chainId !== ev.chainId || prior.taskId !== ev.taskId) {
		        throw new Error("projection: publication requestId is already bound to another chain or task");
		      }
		    }
		    if (ev.taskId !== publication2.taskId) throw new Error("projection: publication checkpoint taskId mismatch");
		    const task2 = state.tasks.get(publication2.taskId);
		    if (!task2 || task2.chainId !== ev.chainId) throw new Error("projection: publication checkpoint task belongs to a different chain");
		    return;
		  }
		  if (contractEvent.type !== "contract/publication-recorded") return;
		  const publication = contractEvent.publication;
		  if (ev.taskId !== publication.taskId) throw new Error("projection: publication event taskId mismatch");
		  const task = state.tasks.get(publication.taskId);
		  if (!task || task.chainId !== ev.chainId) throw new Error("projection: publication task belongs to a different chain");
		  const verifiedByRequest = /* @__PURE__ */ new Map();
		  for (const prior of state.events) {
		    if (prior.kind !== "contract/publication-checkpoint" || !isRecord(prior.payload)) continue;
		    const pending = prior.payload["publication"];
		    if (!isRecord(pending) || pending["step"] !== "verified") continue;
		    if (pending["taskId"] !== publication.taskId || pending["phase"] !== publication.phase || pending["pagePath"] !== publication.pagePath || pending["contentDigest"] !== publication.contentDigest || canonicalDigest(pending["sourceRefs"]) !== canonicalDigest(publication.sourceRefs) || canonicalDigest(pending["result"]) !== canonicalDigest(publication.result)) continue;
		    if (typeof pending["requestId"] !== "string") throw new Error("projection: malformed publication checkpoint requestId");
		    verifiedByRequest.set(pending["requestId"], { event: prior, publication: pending });
		  }
		  if (verifiedByRequest.size !== 1) throw new Error("projection: publication-recorded requires exactly one verified checkpoint");
		  const match = verifiedByRequest.values().next().value;
		  if (match.event.chainId !== ev.chainId || match.event.taskId !== ev.taskId || match.publication.taskId !== publication.taskId) {
		    throw new Error("projection: publication checkpoint chain/task mismatch");
		  }
		}
		function requireContractTask(state, chainId, taskId, subject) {
		  if (typeof taskId !== "string" || taskId.trim().length === 0) {
		    throw new Error(`projection: missing ${subject} taskId`);
		  }
		  const task = state.tasks.get(taskId);
		  if (!task) throw new Error(`projection: unknown contract ${subject} task ${taskId}`);
		  if (task.chainId !== chainId) {
		    throw new Error(`projection: ${subject} task belongs to a different chain: ${taskId}`);
		  }
		  return taskId;
		}
		function requireContractEnvelopeTask(ev, taskId, subject) {
		  if (ev.taskId !== taskId) throw new Error(`projection: ${subject} event taskId mismatch`);
		}
		function requireMainSessionEnvelope(ev, kind) {
		  if (ev.taskId !== null) throw new Error(`projection: ${kind} main-session event taskId must be null`);
		}
		function nestedValue(value, ...keys) {
		  let current = value;
		  for (const key of keys) {
		    if (!isRecord(current)) return void 0;
		    current = current[key];
		  }
		  return current;
		}
		function requireRunSubjectTask(state, chainId, runId, subject) {
		  const run = typeof runId === "string" ? state.contracts?.runs.get(runId) : void 0;
		  if (!run || run.chainId !== chainId) {
		    throw new Error(`projection: ${subject} run is missing or belongs to a different chain`);
		  }
		  return requireContractTask(state, chainId, run.taskId, `${subject} run`);
		}
		function requireAmendmentContextTask(state, chainId, approval, subject) {
		  const context = nestedValue(approval, "context");
		  if (!isRecord(context) || context["kind"] !== "amendment") return;
		  requireContractTask(state, chainId, context["taskId"], `${subject} approval context`);
		}
		function assertContractTaskBindings(state, ev, event) {
		  switch (event.type) {
		    case "contract/plan-proposed": {
		      const producer = requireContractTask(state, ev.chainId, event.producerTaskId, "plan producer");
		      requireContractEnvelopeTask(ev, producer, "plan-proposed");
		      break;
		    }
		    case "contract/revision-requested": {
		      const requester = requireContractTask(state, ev.chainId, event.taskId, "revision requester");
		      const candidateRequester = requireContractTask(state, ev.chainId, event.candidate.requestingTaskId, "revision candidate requester");
		      if (candidateRequester !== requester) throw new Error("projection: revision-requested payload taskId mismatch");
		      requireContractEnvelopeTask(ev, requester, "revision-requested");
		      break;
		    }
		    case "contract/run-requested": {
		      const taskId = requireContractTask(state, ev.chainId, nestedValue(event.request, "request", "taskId"), "run-requested subject");
		      requireContractEnvelopeTask(ev, taskId, "run-requested");
		      break;
		    }
		    case "contract/run-checkpoint": {
		      const taskId = requireContractTask(state, ev.chainId, nestedValue(event.pending, "request", "request", "taskId"), "run-checkpoint subject");
		      requireContractEnvelopeTask(ev, taskId, "run-checkpoint");
		      break;
		    }
		    case "contract/run-recorded": {
		      const taskId = requireContractTask(state, ev.chainId, event.run.taskId, "run-recorded subject");
		      requireContractEnvelopeTask(ev, taskId, "run-recorded");
		      break;
		    }
		    case "contract/run-reconciled": {
		      const taskId = requireContractTask(state, ev.chainId, event.run.taskId, "run-reconciled subject");
		      requireContractEnvelopeTask(ev, taskId, "run-reconciled");
		      if (event.reconciliation.runtimeIdentity.target.kind !== "task" || event.reconciliation.runtimeIdentity.target.taskId !== taskId || event.reconciliation.runtimeIdentity.target.chainId !== ev.chainId) {
		        throw new Error("projection: run-reconciled runtime identity task mismatch");
		      }
		      break;
		    }
		    case "contract/technical-recovery-recorded": {
		      const taskId = requireContractTask(state, ev.chainId, event.recovery.taskId, "technical-recovery");
		      requireContractEnvelopeTask(ev, taskId, "technical-recovery");
		      break;
		    }
		    case "contract/recovery-checkpoint": {
		      const taskId = requireContractTask(state, ev.chainId, event.checkpoint.taskId, "recovery-checkpoint");
		      requireContractEnvelopeTask(ev, taskId, "recovery-checkpoint");
		      break;
		    }
		    case "contract/review-recorded": {
		      const reviewer = requireContractTask(state, ev.chainId, event.review.reviewTaskId, "reviewer");
		      requireContractEnvelopeTask(ev, reviewer, "review-recorded");
		      requireContractTask(state, ev.chainId, event.review.target.taskId, "review target");
		      break;
		    }
		    case "contract/run-assessed": {
		      requireRunSubjectTask(state, ev.chainId, event.assessment.runId, "run assessment subject");
		      if (event.assessment.producer === "agent-analysis") {
		        const author = requireContractTask(state, ev.chainId, event.assessment.authorTaskId, "run assessment author");
		        requireContractEnvelopeTask(ev, author, "run-assessed author");
		      } else if (event.assessment.producer === "system-adapter" && ev.taskId !== null) {
		        throw new Error("projection: system run assessment must have a null event taskId");
		      }
		      break;
		    }
		    case "contract/failure-ledger-recorded": {
		      const entry = event.entry;
		      if (entry.action === "debit") {
		        const taskId = requireRunSubjectTask(state, ev.chainId, entry.runId, "failure debit subject");
		        requireContractEnvelopeTask(ev, taskId, "failure debit");
		      } else if (entry.action === "void") {
		        const debit = typeof entry.debitId === "string" ? state.contracts?.failureLedger.get(entry.debitId) : void 0;
		        if (!debit || debit.action !== "debit" || debit.chainId !== ev.chainId) {
		          throw new Error("projection: failure void subject debit is missing or belongs to a different chain");
		        }
		        const taskId = requireRunSubjectTask(state, ev.chainId, debit.runId, "failure void subject");
		        if (ev.taskId !== null && ev.taskId !== taskId) throw new Error("projection: failure void event taskId mismatch");
		      }
		      break;
		    }
		    case "contract/policy-approved":
		      requireMainSessionEnvelope(ev, "policy-approved");
		      requireAmendmentContextTask(state, ev.chainId, event.approval, "policy");
		      break;
		    case "contract/policy-delta-approved":
		      requireMainSessionEnvelope(ev, "policy-delta-approved");
		      break;
		    case "contract/revision-approved": {
		      requireMainSessionEnvelope(ev, "revision-approved");
		      requireAmendmentContextTask(state, ev.chainId, event.approval, "revision");
		      const candidate = state.contracts?.revisionCandidates.get(event.candidateRef.id);
		      if (candidate) requireContractTask(state, ev.chainId, candidate.requestingTaskId, "revision candidate requester");
		      break;
		    }
		    case "contract/failure-correction-approved": {
		      requireMainSessionEnvelope(ev, "failure-correction-approved");
		      for (const debitId of event.debitIds) {
		        const debit = state.contracts?.failureLedger.get(debitId);
		        if (!debit || debit.action !== "debit" || debit.chainId !== ev.chainId) {
		          throw new Error("projection: failure correction debit is missing or belongs to a different chain");
		        }
		        requireRunSubjectTask(state, ev.chainId, debit.runId, "failure correction subject");
		      }
		      break;
		    }
		  }
		}
		var RUNTIME_BLOCKED_DISPOSITION_RECEIPT_KEYS = [
		  "requestId",
		  "taskId",
		  "expectedBlockEpochId",
		  "disposition",
		  "reason",
		  "target",
		  "blockEpochId",
		  "previousIdentity",
		  "ownerSessionId",
		  "peerId",
		  "controlRef",
		  "actionDigest",
		  "quiescence",
		  "blockedSeq",
		  "previousRoundId",
		  "roundId",
		  "reasonDigest",
		  "quiescenceDigest"
		];
		function requireNonEmptyText(value, label) {
		  if (typeof value !== "string" || !value.trim()) throw new Error(`projection: blocked disposition ${label} is required`);
		}
		function requireTextList(value, label) {
		  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim()) || new Set(value).size !== value.length) {
		    throw new Error(`projection: blocked disposition ${label} is invalid`);
		  }
		}
		function validateRevisionApprovalProof(state, event, task, proof) {
		  const keys = "approvalDigest,approvalId,candidateId,candidateRef,codeDigest,sourcePlanRef,sourcePolicyRef";
		  if (!isRecord(proof) || Object.keys(proof).sort().join(",") !== keys) {
		    throw new Error("projection: approved revision disposition proof has invalid fields");
		  }
		  for (const key of ["candidateRef", "sourcePolicyRef", "sourcePlanRef"]) {
		    const ref = proof[key];
		    if (!isRecord(ref) || Object.keys(ref).sort().join(",") !== "digest,id,revision" || typeof ref["id"] !== "string" || !ref["id"].trim() || !Number.isSafeInteger(ref["revision"]) || Number(ref["revision"]) < 1 || typeof ref["digest"] !== "string" || !/^[a-f0-9]{64}$/.test(ref["digest"])) {
		      throw new Error("projection: approved revision disposition reference is invalid");
		    }
		  }
		  requireNonEmptyText(proof["candidateId"], "revision candidate id");
		  requireNonEmptyText(proof["approvalId"], "revision approval id");
		  requireNonEmptyText(proof["approvalDigest"], "revision approval digest");
		  requireNonEmptyText(proof["codeDigest"], "revision code digest");
		  const candidateId = proof["candidateId"];
		  const index = state.contracts;
		  const request = index?.revisionRequests.get(candidateId);
		  const binding = index?.revisionApprovals.get(candidateId);
		  const approval = index?.approvals.get(proof["approvalId"]);
		  const active = index?.active.get(event.chainId);
		  if (!request || request.chainId !== event.chainId || request.taskId !== task.id || request.candidate.requestingTaskId !== task.id || canonicalDigest(request.candidate.ref) !== canonicalDigest(proof["candidateRef"]) || canonicalDigest(request.oldRefs.policyRef) !== canonicalDigest(proof["sourcePolicyRef"]) || canonicalDigest(request.oldRefs.planRef) !== canonicalDigest(proof["sourcePlanRef"]) || request.codeDigest !== proof["codeDigest"] || !binding || binding.chainId !== event.chainId || binding.approvalId !== proof["approvalId"] || canonicalDigest(binding.candidateRef) !== canonicalDigest(request.candidate.ref) || !approval || canonicalDigest(approval) !== proof["approvalDigest"] || approval.source !== "userQuestions" || approval.decision !== "approved" || approval.candidateDigest !== request.candidate.ref.digest || approval.context.kind !== "amendment" || approval.context.chainId !== event.chainId || approval.context.taskId !== task.id || approval.context.codeDigest !== request.codeDigest || canonicalDigest(approval.context.policyRef) !== canonicalDigest(request.oldRefs.policyRef) || canonicalDigest(approval.context.planRef) !== canonicalDigest(request.oldRefs.planRef) || index?.consumedApprovals.get(approval.id) !== canonicalDigest(approval) || !active || canonicalDigest(active.policyRef) !== canonicalDigest(binding.newPolicyRef) || canonicalDigest(active.planRef) !== canonicalDigest(binding.newPlanRef)) {
		    throw new Error("projection: approved revision disposition is not bound to the consumed Ask Me receipt and active amendment");
		  }
		}
		function validateBlockedDispositionReceipt(state, event, task, blockEvent) {
		  const chain = state.chains.get(task.chainId);
		  const policy = state.runtime.adoptedChains.get(task.chainId);
		  const raw = event.payload["runtimeDisposition"];
		  const optionalKeys = isRecord(raw) ? ["condition", "revisionApproval"].filter((key) => Object.hasOwn(raw, key)) : [];
		  const keys = [...RUNTIME_BLOCKED_DISPOSITION_RECEIPT_KEYS, ...optionalKeys];
		  if (!chain || policy?.blockedDispositionVersion !== 1 || event.author !== "system" || optionalKeys.length > 1 || !isRecord(raw) || Object.keys(raw).sort().join(",") !== keys.sort().join(",")) {
		    throw new Error("projection: epoch-bound V2 unblock requires a system disposition receipt");
		  }
		  const receipt = raw;
		  requireNonEmptyText(receipt.requestId, "requestId");
		  requireNonEmptyText(receipt.taskId, "taskId");
		  requireNonEmptyText(receipt.expectedBlockEpochId, "expectedBlockEpochId");
		  requireNonEmptyText(receipt.blockEpochId, "blockEpochId");
		  requireNonEmptyText(receipt.ownerSessionId, "ownerSessionId");
		  requireNonEmptyText(receipt.peerId, "peerId");
		  requireNonEmptyText(receipt.controlRef, "controlRef");
		  requireNonEmptyText(receipt.roundId, "roundId");
		  if (receipt.disposition !== "continue") {
		    throw new Error("projection: this V2 unblock disposition requires additional verified condition evidence");
		  }
		  if (receipt.taskId !== task.id || event.taskId !== task.id || receipt.target.kind !== "task" || receipt.target.chainId !== task.chainId || receipt.target.taskId !== task.id || receipt.ownerSessionId !== chain.ownerSessionId || receipt.controlRef !== `blocked-disposition:${receipt.requestId}`) {
		    throw new Error("projection: blocked disposition target or owner binding mismatch");
		  }
		  const blockEpoch = isRecord(blockEvent.payload) && isRecord(blockEvent.payload["blockEpoch"]) ? blockEvent.payload["blockEpoch"] : null;
		  if (!blockEpoch || blockEvent.seq !== receipt.blockedSeq || blockEpoch["id"] !== receipt.blockEpochId || receipt.expectedBlockEpochId !== receipt.blockEpochId || event.payload["blockedSeq"] !== blockEvent.seq || event.payload["blockEpochId"] !== receipt.blockEpochId) {
		    throw new Error("projection: blocked disposition does not match the current block epoch");
		  }
		  const previousIdentity = blockEpoch["identity"] === null ? null : validateRuntimeIdentity(blockEpoch["identity"]);
		  if (receipt.previousIdentity === null !== (previousIdentity === null) || previousIdentity && (!receipt.previousIdentity || canonicalDigest(receipt.previousIdentity) !== canonicalDigest(previousIdentity))) {
		    throw new Error("projection: blocked disposition previous identity mismatch");
		  }
		  const reason = event.payload["reason"];
		  if (typeof reason !== "string" || reason.trim().length === 0 || reason !== receipt.reason || receipt.reasonDigest !== canonicalDigest(reason)) {
		    throw new Error("projection: blocked disposition reason digest mismatch");
		  }
		  if (receipt.actionDigest !== runtimeBlockedDispositionActionDigest({
		    requestId: receipt.requestId,
		    target: receipt.target,
		    blockEpochId: receipt.blockEpochId,
		    disposition: receipt.disposition,
		    reason,
		    peerId: receipt.peerId,
		    ...receipt.revisionApproval ? { revisionApproval: receipt.revisionApproval } : {}
		  })) throw new Error("projection: blocked disposition action digest mismatch");
		  if (receipt.quiescenceDigest !== runtimeBlockedDispositionQuiescenceDigest(receipt.quiescence)) {
		    throw new Error("projection: blocked disposition quiescence digest mismatch");
		  }
		  if (receipt.quiescence?.kind === "host-agent") {
		    const evidence = receipt.quiescence.evidence;
		    const evidenceKeys = isRecord(evidence) ? Object.keys(evidence).sort().join(",") : "";
		    const isCurrentEvidence = evidenceKeys === "agentId,drainedContinuableChildIds,inactiveOneShotDescendantIds,liveDescendantAgentIds,sessionId,terminalSessionIds";
		    const isExtendedEvidence = evidenceKeys === "agentId,agentPresence,drainedContinuableChildIds,inactiveOneShotDescendantIds,liveDescendantAgentIds,sessionId,stoppedJobIds,terminalSessionIds";
		    if (!previousIdentity || !isRecord(evidence) || !isCurrentEvidence && !isExtendedEvidence || evidence.sessionId !== previousIdentity.sessionId || evidence.agentId !== previousIdentity.sessionId || isExtendedEvidence && evidence.agentPresence !== "present" && !((receipt.condition?.kind === "runtime-environment-continue-requested" || receipt.condition?.kind === "runtime-checklist-recheck-resolved") && evidence.agentPresence === "absent" && Array.isArray(evidence.terminalSessionIds) && evidence.terminalSessionIds.length === 0 && Array.isArray(evidence.drainedContinuableChildIds) && evidence.drainedContinuableChildIds.length === 0)) {
		      throw new Error("projection: blocked disposition Host evidence is not bound to the stopped Agent");
		    }
		    requireTextList(evidence.liveDescendantAgentIds, "liveDescendantAgentIds");
		    requireTextList(evidence.terminalSessionIds, "terminalSessionIds");
		    requireTextList(evidence.inactiveOneShotDescendantIds, "inactiveOneShotDescendantIds");
		    if (isCurrentEvidence || isExtendedEvidence) requireTextList(evidence.drainedContinuableChildIds, "drainedContinuableChildIds");
		    if (isExtendedEvidence) requireTextList(evidence.stoppedJobIds, "stoppedJobIds");
		    if (evidence.liveDescendantAgentIds.length > 0) throw new Error("projection: blocked disposition still has live descendants");
		  } else if (receipt.quiescence?.kind === "never-launched") {
		    const proof = receipt.quiescence;
		    if (Object.keys(proof).sort().join(",") !== "attemptCount,kind,launchCount,sessionId" || previousIdentity !== null || proof["sessionId"] !== task.sessionId || proof["attemptCount"] !== 0 || proof["launchCount"] !== 0) {
		      throw new Error("projection: never-launched proof does not match the task history");
		    }
		    const targetKey = runtimeTargetKey({ kind: "task", chainId: task.chainId, taskId: task.id });
		    if ([...state.runtime.attempts.values()].some((attempt) => runtimeTargetKey(attempt.identity.target) === targetKey) || [...state.runtime.launches.values()].some((launch) => runtimeTargetKey(launch.identity.target) === targetKey) || state.events.some((prior) => prior.taskId === task.id && (prior.kind === "task/session-created" || prior.kind === "task/claimed"))) {
		      throw new Error("projection: never-launched proof conflicts with persisted runtime history");
		    }
		  } else {
		    throw new Error("projection: blocked disposition quiescence proof is unavailable");
		  }
		  const current = state.runtime.currentByTarget.get(runtimeTargetKey(receipt.target));
		  if (receipt.previousRoundId !== (current?.roundId ?? null)) {
		    throw new Error("projection: blocked disposition previous round is stale");
		  }
		  if (previousIdentity) {
		    const attempt = state.runtime.attempts.get(runtimeAttemptKey(previousIdentity));
		    if (!current || current.roundId !== previousIdentity.roundId || current.attemptId !== previousIdentity.attemptId || !attempt || attempt.status !== "settled") {
		      throw new Error("projection: blocked disposition owner attempt was not settled");
		    }
		  } else if (current?.attemptId) {
		    throw new Error("projection: blocked disposition has an unbound current runtime attempt");
		  }
		  if (policy.blockedConditionVersion === 1 && !Object.hasOwn(raw, "condition") && !Object.hasOwn(raw, "revisionApproval")) {
		    throw new Error("projection: blocked disposition condition or approved revision evidence is required");
		  }
		  if (Object.hasOwn(raw, "condition")) {
		    const condition = receipt.condition;
		    const valid = condition.kind === "ocr-preflight-available" ? matchesPersistedOcrCondition(state, task, blockEvent, condition) : condition.kind === "runtime-stale-reclaimed" ? matchesPersistedStaleReclaimCondition(state, task, blockEvent, condition) : condition.kind === "runtime-environment-continue-requested" ? matchesPersistedEnvironmentCondition(task, blockEvent, condition) : condition.kind === "runtime-checklist-recheck-resolved" ? matchesPersistedChecklistCondition(state, task, blockEvent, condition) : condition.kind === "runtime-review-conclusion-void" ? matchesPersistedReviewConclusionCondition(task, blockEvent, condition) : condition.kind === "runtime-author-disposition-release" ? matchesPersistedAuthorDispositionCondition(task, blockEvent, condition) : condition.kind === "runtime-budget-window-release" ? matchesPersistedBudgetWindowCondition(task, blockEvent, condition) : false;
		    if (!valid) throw new Error("projection: blocked disposition condition evidence is invalid or stale");
		  }
		  if (Object.hasOwn(raw, "revisionApproval")) {
		    validateRevisionApprovalProof(state, event, task, receipt.revisionApproval);
		  }
		  return receipt;
		}
		function applyTo(state, ev) {
		  const next = { ...state, events: [...state.events, ev] };
		  const kind = ev.kind;
		  if (typeof kind === "string" && kind.startsWith("contract/")) {
		    const chain = state.chains.get(ev.chainId);
		    if (!chain) throw new Error("projection: unknown chain " + ev.chainId);
		    if (chain.executionContractVersion !== 2) {
		      throw new Error("projection: contract event requires executionContractVersion 2 for chain " + ev.chainId);
		    }
		    if (ev.taskId !== null) {
		      if (typeof ev.taskId !== "string") throw new Error("projection: invalid contract event taskId");
		      const task = state.tasks.get(ev.taskId);
		      if (!task) throw new Error("projection: unknown contract event task " + ev.taskId);
		      if (task.chainId !== ev.chainId) throw new Error("projection: contract event task belongs to a different chain: " + ev.taskId);
		    }
		    const payload = ev.payload;
		    if (typeof payload !== "object" || payload === null || Array.isArray(payload) || Object.getPrototypeOf(payload) !== Object.prototype && Object.getPrototypeOf(payload) !== null) {
		      throw new Error("projection: malformed contract event payload");
		    }
		    if (Object.hasOwn(payload, "type")) throw new Error("projection: contract payload must not contain type");
		    if (payload["chainId"] !== ev.chainId) {
		      throw new Error("projection: contract event chainId mismatch");
		    }
		    const contractEvent = { ...payload, type: kind };
		    if ((contractEvent.type === "contract/policy-approved" || contractEvent.type === "contract/policy-delta-approved") && chain.v2Acceptance && contractEvent.approval.context.kind === "planning") {
		      if (canonicalDigest(contractEvent.policy.ref) !== canonicalDigest(chain.v2Acceptance.policyRef) || canonicalDigest(contractEvent.approval) !== chain.v2Acceptance.approvalDigest || contractEvent.approval.context.kind !== "planning" || contractEvent.approval.context.sessionId !== chain.v2Acceptance.sessionId || contractEvent.approval.context.repoDir !== chain.v2Acceptance.repoDir) {
		        throw new Error("projection: acceptance chain policy receipt binding mismatch");
		      }
		    }
		    assertContractTaskBindings(state, ev, contractEvent);
		    const historicalDebitRun = contractEvent.type === "contract/failure-ledger-recorded" && contractEvent.entry.action === "debit" ? state.contracts?.runs.get(contractEvent.entry.runId) : void 0;
		    const historicalDebit = !!historicalDebitRun && contractEvent.type === "contract/failure-ledger-recorded" && !!runtimeGreenWindowForRun(state, historicalDebitRun, contractEvent.entry.obligationId);
		    const contracts = applyContractEvent(state.contracts ?? emptyContractIndex(), contractEvent, historicalDebit);
		    assertPublicationEnvelope(state, ev, contractEvent);
		    next.contracts = contracts;
		    return next;
		  }
		  if (isRuntimeEventKind(kind)) {
		    const runtimeState = applyRuntimeEvent(state, ev);
		    return { ...runtimeState, events: next.events };
		  }
		  switch (ev.kind) {
		    case "chain/created": {
		      const p = ev.payload;
		      if (typeof p.id !== "string" || p.id !== ev.chainId) {
		        throw new Error("projection: chain/created chainId mismatch");
		      }
		      if (state.chains.has(p.id)) {
		        throw new Error("projection: duplicate chain/created id " + p.id);
		      }
		      const executionContractV2 = isV2ExecutionContract(p.executionContractVersion);
		      if (p.executionContractVersion !== void 0 && p.executionContractVersion !== null && !executionContractV2) {
		        throw new Error("projection: unsupported executionContractVersion marker");
		      }
		      if (p.v2Acceptance !== void 0 && (!executionContractV2 || !isV2AcceptanceBinding(p.v2Acceptance))) {
		        throw new Error("projection: malformed v2 acceptance binding");
		      }
		      next.chains = new Map(state.chains).set(p.id, {
		        ...p,
		        status: "planning",
		        workspaceDir: p.workspaceDir ?? null,
		        checklistContractVersion: p.checklistContractVersion === 1 ? 1 : null,
		        executionContractVersion: executionContractV2 ? 2 : null,
		        capabilities: p.capabilities ?? null
		      });
		      break;
		    }
		    case "chain/executing":
		    case "chain/merge-requested":
		    case "chain/completed":
		    case "chain/blocked":
		    case "chain/reopened": {
		      const c = state.chains.get(ev.chainId);
		      if (!c) throw new Error("projection: unknown chain " + ev.chainId);
		      next.chains = new Map(state.chains).set(ev.chainId, { ...c, status: transitionChain(c.status, ev.kind) });
		      break;
		    }
		    case "acceptance/requested":
		    case "acceptance/draft-saved":
		    case "acceptance/submitted":
		    case "acceptance/passed":
		    case "acceptance/failed": {
		      const c = state.chains.get(ev.chainId);
		      if (!c) throw new Error("projection: unknown chain " + ev.chainId);
		      if (c.executionContractVersion !== 2) {
		        throw new Error("projection: human acceptance requires an execution-contract-v2 chain");
		      }
		      next.chains = new Map(state.chains).set(ev.chainId, { ...c, status: transitionChain(c.status, ev.kind) });
		      next.acceptances = applyAcceptanceEvent(state.acceptances, ev);
		      break;
		    }
		    // The batch close and the human confirmation are facts about the
		    // acceptance; they do not change the chain's lifecycle.
		    case "acceptance/batch-closed":
		    case "acceptance/confirmation-granted": {
		      const c = state.chains.get(ev.chainId);
		      if (!c) throw new Error("projection: unknown chain " + ev.chainId);
		      if (c.executionContractVersion !== 2) {
		        throw new Error("projection: human acceptance requires an execution-contract-v2 chain");
		      }
		      next.acceptances = applyAcceptanceEvent(state.acceptances, ev);
		      break;
		    }
		    // Confirmation reason is an audit record; chain remains awaiting until merge success.
		    case "chain/merge-confirmed": {
		      if (!state.chains.has(ev.chainId)) throw new Error("projection: unknown chain " + ev.chainId);
		      break;
		    }
		    case "chain/closeout-stage": {
		      if (!state.chains.has(ev.chainId) || ev.author !== "system" || !["audit-verified", "intent", "remote-uncertain", "remote-verified", "workspace-synced", "cleanup-completed"].includes(String(ev.payload["stage"]))) {
		        throw new Error("projection: invalid closeout stage");
		      }
		      if (String(ev.payload["stage"]) === "audit-verified") {
		        const existing = state.auditWarnings.get(ev.chainId);
		        if (existing && existing.confirmedAt === null && existing.resolvedAt === null && existing.warnedSeq < ev.seq) {
		          next.auditWarnings = new Map(state.auditWarnings).set(ev.chainId, {
		            ...existing,
		            resolvedAt: ev.at,
		            resolvedSeq: ev.seq,
		            resolvedBy: "system"
		          });
		        }
		      }
		      break;
		    }
		    case "chain/root-task-set": {
		      const c = state.chains.get(ev.chainId);
		      if (!c) throw new Error("projection: unknown chain " + ev.chainId);
		      next.chains = new Map(state.chains).set(ev.chainId, { ...c, rootTaskId: String(ev.payload["rootTaskId"] ?? "") });
		      break;
		    }
		    // audit 事件不改 Chain 状态，只写验收核对视图（auditWarnings）
		    case "chain/audit-warning": {
		      const c = state.chains.get(ev.chainId);
		      if (!c) throw new Error("projection: unknown chain " + ev.chainId);
		      const evidence = ev.payload["evidence"] ?? [];
		      const audit = {
		        evidence,
		        warnedAt: ev.at,
		        warnedSeq: ev.seq,
		        confirmedAt: null,
		        confirmedBy: null,
		        confirmedSeq: null,
		        resolvedAt: null,
		        resolvedSeq: null,
		        resolvedBy: null
		      };
		      next.auditWarnings = new Map(state.auditWarnings).set(ev.chainId, audit);
		      break;
		    }
		    case "chain/audit-confirmed": {
		      const c = state.chains.get(ev.chainId);
		      if (!c) throw new Error("projection: unknown chain " + ev.chainId);
		      const existing = state.auditWarnings.get(ev.chainId);
		      if (!existing) throw new Error("projection: audit-confirmed without audit-warning: " + ev.chainId);
		      next.auditWarnings = new Map(state.auditWarnings).set(ev.chainId, {
		        ...existing,
		        confirmedAt: ev.at,
		        confirmedBy: ev.author,
		        confirmedSeq: ev.seq
		      });
		      break;
		    }
		    // 链标题改名（非状态转换，只更新 title；快照重放可见）
		    case "chain/title-updated": {
		      const c = state.chains.get(ev.chainId);
		      if (!c) throw new Error("projection: unknown chain " + ev.chainId);
		      next.chains = new Map(state.chains).set(ev.chainId, { ...c, title: String(ev.payload["to"] ?? "") });
		      break;
		    }
		    // 任务标题改名（非状态转换，只更新 title）
		    case "task/renamed": {
		      if (!ev.taskId) throw new Error("projection: event without taskId");
		      const t = state.tasks.get(ev.taskId);
		      if (!t) throw new Error("projection: unknown task " + ev.taskId);
		      next.tasks = new Map(state.tasks).set(ev.taskId, { ...t, title: String(ev.payload["to"] ?? "") });
		      break;
		    }
		    case "task/created": {
		      const p = ev.payload;
		      const taskPayload = { ...p };
		      delete taskPayload.phaseCardCommit;
		      if (!p.id || !p.assignee) throw new Error("projection: malformed task/created");
		      if (p.chainId !== ev.chainId) throw new Error("projection: task/created chainId mismatch");
		      if (ev.taskId !== p.id) throw new Error("projection: task/created taskId mismatch");
		      const chain = state.chains.get(ev.chainId);
		      if (!chain || chain.id !== ev.chainId) {
		        throw new Error("projection: task/created references unknown chain " + ev.chainId);
		      }
		      if (state.tasks.has(p.id)) {
		        throw new Error("projection: duplicate task/created id " + p.id);
		      }
		      const normalized = {
		        ...taskPayload,
		        status: p.status ?? "todo",
		        parents: p.parents ?? [],
		        children: p.children ?? [],
		        attempts: p.attempts ?? 0,
		        heartbeats: p.heartbeats ?? [],
		        sessionId: p.sessionId ?? "kbn-" + p.id,
		        sessionRotations: p.sessionRotations ?? 0,
		        reworkOfTaskId: p.reworkOfTaskId ?? null,
		        resumeSessionId: p.resumeSessionId ?? null,
		        reviewAttempt: p.reviewAttempt ?? 0,
		        reviewStatus: p.reviewStatus ?? "not-required",
		        capabilities: p.capabilities ?? null,
		        replacementOfTaskId: p.replacementOfTaskId ?? null,
		        replacedByTaskId: p.replacedByTaskId ?? null
		      };
		      next.tasks = new Map(state.tasks).set(p.id, normalized);
		      break;
		    }
		    case "task/session-created": {
		      const payload = ev.payload;
		      if (isRecord(payload) && payload["runtimeIdentity"] === void 0 && state.runtime.adoptedChains.get(ev.chainId)?.deliveryAnchorVersion !== 1) break;
		      if (!ev.taskId) throw new Error("projection: session creation receipt without taskId");
		      const task = state.tasks.get(ev.taskId);
		      const chain = task ? state.chains.get(task.chainId) : void 0;
		      const priorReceipts = state.events.filter((prior) => prior.taskId === ev.taskId && prior.kind === "task/session-created");
		      const currentReceiptExists = priorReceipts.some((prior) => isRecord(prior.payload) && prior.payload["sessionId"] === task?.sessionId);
		      if (!task || task.chainId !== ev.chainId || chain?.executionContractVersion !== 2 || ev.author !== "system" || !isRecord(payload) || Object.keys(payload).some((key) => key !== "sessionId" && key !== "runtimeIdentity") || payload["sessionId"] !== task.sessionId || task.resumeSessionId !== null || currentReceiptExists) {
		        throw new Error("projection: invalid or duplicate V2 session creation receipt");
		      }
		      const runtimeIdentityValue = payload["runtimeIdentity"];
		      if (runtimeIdentityValue === void 0) {
		        throw new Error("projection: V2 runtime session creation receipt requires an identity");
		      } else {
		        const identity = validateRuntimeIdentity(runtimeIdentityValue);
		        const target = identity.target;
		        const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
		        const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
		        const anchorRequired = state.runtime.adoptedChains.get(task.chainId)?.deliveryAnchorVersion === 1 && task.assignee === "d" && task.mode === "execute";
		        const anchorIssue = anchorRequired ? deliveryAnchorSetIssue({
		          anchors: deliveryAnchorsForTask(state.runtime, task.id),
		          chainId: task.chainId,
		          taskId: task.id,
		          approvedRepoDirs: resolveApprovedRepoBindings(state, task.chainId).map((binding) => binding.repoDir),
		          target,
		          sessionId: identity.sessionId
		        }) : null;
		        if (target.kind !== "task" || target.chainId !== task.chainId || target.taskId !== task.id || identity.sessionId !== payload["sessionId"] || task.status !== "ready" || current?.roundId !== identity.roundId || current.attemptId !== identity.attemptId || attempt?.status !== "reserved" || anchorRequired && anchorIssue !== null) {
		          throw new Error("projection: V2 runtime session creation receipt is not bound to the reserved attempt" + (anchorIssue?.code === "anchor-missing-for-repo" ? `: ${anchorIssue.message}` : ""));
		        }
		      }
		      break;
		    }
		    case "task/session-rotated": {
		      if (!ev.taskId) throw new Error("projection: session rotation without taskId");
		      const task = state.tasks.get(ev.taskId);
		      const payload = ev.payload;
		      if (!task || !isRecord(payload)) throw new Error("projection: invalid session rotation event");
		      const automaticRotation = ev.author === "system" && typeof payload["reason"] === "string" && payload["reason"].startsWith("auto-recovery:") && typeof payload["requestId"] === "string" && payload["requestId"].startsWith("auto:");
		      if (ev.author !== "human" && !automaticRotation || automaticRotation && task.status !== "interrupted" || Object.keys(payload).sort().join(",") !== "fromSessionId,reason,requestId,toSessionId" || typeof payload["fromSessionId"] !== "string" || payload["fromSessionId"] !== task.sessionId || typeof payload["toSessionId"] !== "string" || payload["toSessionId"] !== nextRotatedSessionId(task) || typeof payload["requestId"] !== "string" || payload["requestId"].trim().length === 0 || state.events.some((prior) => prior.kind === "task/session-rotated" && isRecord(prior.payload) && prior.payload["requestId"] === payload["requestId"]) || typeof payload["reason"] !== "string" || payload["reason"].trim().length === 0) {
		        throw new Error("projection: invalid session rotation event");
		      }
		      next.tasks = new Map(state.tasks).set(task.id, {
		        ...task,
		        sessionId: payload["toSessionId"],
		        sessionRotations: (task.sessionRotations ?? 0) + 1
		      });
		      break;
		    }
		    case "task/claimed":
		    case "task/heartbeat":
		    case "task/completed":
		    case "task/blocked":
		    case "task/unblocked":
		    case "task/failed":
		    case "task/archived": {
		      if (!ev.taskId) throw new Error("projection: event without taskId");
		      const t = state.tasks.get(ev.taskId);
		      if (!t) throw new Error("projection: unknown task " + ev.taskId);
		      if (ev.kind === "task/failed" && state.runtime.adoptedChains.has(ev.chainId)) {
		        throw new Error("projection: adopted V2 runtime tasks cannot return to task/failed");
		      }
		      if (ev.kind === "task/blocked" && state.runtime.adoptedChains.get(t.chainId)?.blockedDispositionVersion === 1) {
		        const epoch = ev.payload["blockEpoch"];
		        if (!isRecord(epoch) || Object.keys(epoch).sort().join(",") !== "id,identity,reasonDigest" || typeof epoch["id"] !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(epoch["id"]) || typeof epoch["reasonDigest"] !== "string" || !/^[0-9a-f]{64}$/i.test(epoch["reasonDigest"]) || typeof ev.payload["reason"] !== "string" || canonicalDigest(ev.payload["reason"]) !== epoch["reasonDigest"]) {
		          throw new Error("projection: new V2 task block requires a valid disposition epoch");
		        }
		        if (state.events.some((prior) => prior.kind === "task/blocked" && isRecord(prior.payload) && isRecord(prior.payload["blockEpoch"]) && prior.payload["blockEpoch"]["id"] === epoch["id"])) {
		          throw new Error("projection: block epoch id is already in use");
		        }
		        const target = { kind: "task", chainId: t.chainId, taskId: t.id };
		        const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
		        const epochIdentity = epoch["identity"] === null ? null : validateRuntimeIdentity(epoch["identity"]);
		        if (epochIdentity && runtimeTargetKey(epochIdentity.target) !== runtimeTargetKey(target)) {
		          throw new Error("projection: block epoch identity targets a different task");
		        }
		        if (current?.attemptId) {
		          if (!epochIdentity || current.roundId !== epochIdentity.roundId || current.attemptId !== epochIdentity.attemptId || !state.runtime.attempts.has(runtimeAttemptKey(epochIdentity))) {
		            throw new Error("projection: block epoch must bind the current runtime owner");
		          }
		        } else if (epochIdentity) {
		          throw new Error("projection: block epoch identity has no current runtime owner");
		        }
		      }
		      const updated = { ...t, status: transitionTask(t.status, ev.kind) };
		      if (ev.kind === "task/blocked") {
		        const epoch = isRecord(ev.payload["blockEpoch"]) ? ev.payload["blockEpoch"] : null;
		        updated.blockedEpochId = typeof epoch?.["id"] === "string" ? epoch["id"] : null;
		      }
		      if (ev.kind === "task/heartbeat") updated.heartbeats = [...t.heartbeats, ev.at];
		      if (ev.kind === "task/failed" && !ev.payload["infra"]) updated.attempts = t.attempts + 1;
		      if (ev.kind === "task/unblocked") {
		        const currentBlock = [...state.events].reverse().find((prior) => prior.taskId === ev.taskId && prior.kind === "task/blocked");
		        if (currentBlock && isRecord(currentBlock.payload) && isRecord(currentBlock.payload["blockEpoch"])) {
		          const receipt = validateBlockedDispositionReceipt(state, ev, t, currentBlock);
		          if (receipt.condition?.kind === "runtime-review-conclusion-void" && state.contracts) {
		            const prior = state.contracts.reviews.get(t.id);
		            const terminal = state.events.some((event) => event.chainId === t.chainId && event.taskId === t.id && (event.kind === "task/completed" || isTerminalReviewKind(event.kind)));
		            const priorEvent = state.events.findLast((event) => event.chainId === t.chainId && event.taskId === t.id && event.kind === "contract/review-recorded");
		            if (prior && (prior.reasonKind !== "method-revision" || terminal || !priorEvent || state.events.indexOf(priorEvent) >= state.events.indexOf(currentBlock) || canonicalDigest(priorEvent.payload["review"]) !== canonicalDigest(prior))) {
		              throw new Error("projection: void review condition conflicts with a terminal review");
		            }
		            if (prior) {
		              const reviews = new Map(state.contracts.reviews);
		              reviews.delete(t.id);
		              next.contracts = { ...state.contracts, reviews };
		            }
		          }
		          updated.blockedEpochId = null;
		          updated.attempts = t.attempts;
		        } else {
		          updated.blockedEpochId = null;
		          updated.attempts = 0;
		        }
		      }
		      if (ev.kind === "task/archived" && typeof ev.payload["replacedByTaskId"] === "string") {
		        updated.replacedByTaskId = ev.payload["replacedByTaskId"];
		      }
		      if (ev.kind === "task/completed") {
		        const p = ev.payload;
		        next.handoffs = new Map(state.handoffs).set(ev.taskId, p);
		      }
		      next.tasks = new Map(state.tasks).set(ev.taskId, updated);
		      break;
		    }
		    case "task/completion-rejected": {
		      if (!ev.taskId || !state.tasks.has(ev.taskId)) throw new Error("projection: completion rejection references unknown task");
		      break;
		    }
		    case "task/tdd-order-unproven": {
		      if (!ev.taskId || !state.tasks.has(ev.taskId)) throw new Error("projection: tdd order fact references unknown task");
		      break;
		    }
		    case "task/tdd-order-assessed": {
		      if (!ev.taskId || !state.tasks.has(ev.taskId)) throw new Error("projection: tdd order assessment references unknown task");
		      break;
		    }
		    // 评审事件（交付质量链）：非状态转换——按 payload.targetTaskId 更新被评审任务 reviewStatus
		    case "review/passed":
		    case "review/failed":
		    case "review/gave-up":
		    case "review/waived": {
		      const targetId = String(ev.payload["targetTaskId"] ?? "");
		      const t = state.tasks.get(targetId);
		      if (!t) throw new Error("projection: unknown review target " + targetId);
		      const status = ev.kind === "review/passed" ? "passed" : ev.kind === "review/failed" ? "failed" : ev.kind === "review/waived" ? "waived" : "gave-up";
		      next.tasks = new Map(state.tasks).set(targetId, { ...t, reviewStatus: status });
		      break;
		    }
		    case "spec-card/created":
		    case "spec-card/edited": {
		      const p = ev.payload;
		      const card = {
		        ...p,
		        targetBranch: typeof p.targetBranch === "string" && p.targetBranch ? p.targetBranch : null,
		        tddPlan: p.tddPlan ?? null,
		        tddPlanRevision: Number.isSafeInteger(p.tddPlanRevision) && p.tddPlanRevision >= 0 ? p.tddPlanRevision : 0,
		        baselineRef: typeof p.baselineRef === "string" && p.baselineRef ? p.baselineRef : null,
		        baselineSha: typeof p.baselineSha === "string" && p.baselineSha ? p.baselineSha : null,
		        // 旧事件无 greenfield 字段 → 既有仓库（不凭空声明绿地）。
		        greenfield: p.greenfield === true
		      };
		      next.specCards = new Map(state.specCards).set(p.id, card);
		      if (ev.kind === "spec-card/created") {
		        const c = state.chains.get(p.chainId);
		        if (c && !c.specCardId) {
		          next.chains = new Map(state.chains).set(p.chainId, { ...c, specCardId: p.id });
		        }
		      }
		      break;
		    }
		    case "spec-card/tdd-plan-amended": {
		      const id = String(ev.payload["id"] ?? "");
		      const card = state.specCards.get(id);
		      if (!card) throw new Error("projection: unknown spec card " + id);
		      if (ev.author !== "human") throw new Error("projection: only human may amend an approved TDD plan");
		      const status = transitionSpecCard(card.status, ev.kind);
		      const currentRevision = card.tddPlanRevision ?? 0;
		      const previousRevision = ev.payload["previousRevision"];
		      const revision = ev.payload["revision"];
		      if (previousRevision !== currentRevision || revision !== currentRevision + 1) {
		        throw new Error(`projection: stale TDD plan revision for ${id} (current ${currentRevision}, previous ${String(previousRevision)}, next ${String(revision)})`);
		      }
		      const currentHash = tddPlanSha256(card.tddPlan ?? null);
		      if (ev.payload["previousPlanSha256"] !== currentHash) throw new Error("projection: previous TDD plan fingerprint mismatch for " + id);
		      const amendedPlan = ev.payload["tddPlan"];
		      if (!isTddPlanEnvelope(amendedPlan)) throw new Error("projection: invalid amended TDD plan envelope for " + id);
		      const nextHash = tddPlanSha256(amendedPlan);
		      if (ev.payload["tddPlanSha256"] !== nextHash || nextHash === currentHash) throw new Error("projection: amended TDD plan fingerprint mismatch for " + id);
		      if (Object.hasOwn(ev.payload, "approval")) {
		        const approval = ev.payload["approval"];
		        if (!approval || typeof approval !== "object" || Array.isArray(approval) || approval["source"] !== "userQuestions" || approval["chainId"] !== card.chainId || ev.chainId !== card.chainId || approval["specCardId"] !== id || approval["revision"] !== currentRevision || approval["planSha256"] !== nextHash) {
		          throw new Error("projection: TDD amendment approval mismatch for " + id);
		        }
		      }
		      if (typeof ev.payload["reason"] !== "string" || !ev.payload["reason"].trim()) throw new Error("projection: TDD plan amendment reason required");
		      next.specCards = new Map(state.specCards).set(id, {
		        ...card,
		        status,
		        tddPlan: amendedPlan,
		        tddPlanRevision: currentRevision + 1
		      });
		      break;
		    }
		    case "spec-card/approved": {
		      const id = String(ev.payload["id"] ?? "");
		      const s = state.specCards.get(id);
		      if (!s) throw new Error("projection: unknown spec card " + id);
		      next.specCards = new Map(state.specCards).set(id, { ...s, status: transitionSpecCard(s.status, ev.kind), approvedAt: ev.at, approvedBy: ev.author });
		      break;
		    }
		  }
		  return next;
		}

		// client/board-store.ts
		function hydrate(wire) {
		  return {
		    chains: new Map(wire.chains.map((value) => [value.id, value])),
		    tasks: new Map(wire.tasks.map((value) => [value.id, value])),
		    specCards: new Map(wire.specCards.map((value) => [value.id, value])),
		    handoffs: new Map(wire.handoffs.map(({ id, ...value }) => [id, value])),
		    auditWarnings: new Map(wire.auditWarnings.map(({ chainId, ...value }) => [chainId, value])),
		    runtime: wire.runtime ? runtimeIndexFromWire(wire.runtime) : emptyRuntimeIndex(),
		    acceptances: wire.acceptances ? {
		      candidates: new Map(wire.acceptances.candidates),
		      drafts: new Map(wire.acceptances.drafts),
		      acceptances: new Map(wire.acceptances.acceptances),
		      batches: new Map(wire.acceptances.batches),
		      confirmations: new Map(Object.entries((wire.acceptances.confirmations ?? []).reduce((acc, entry) => {
		        var _a;
		        (acc[_a = entry.chainId] ?? (acc[_a] = [])).push(entry);
		        return acc;
		      }, {})))
		    } : void 0,
		    events: wire.events
		  };
		}
		var OPTIMISTIC_STATUS = {
		  block: "blocked",
		  unblock: "ready",
		  complete: "done",
		  archive: "archived",
		  retry: "running"
		};
		function applyOptimistic(board, taskId, status) {
		  const task = board.tasks.get(taskId);
		  if (!task || task.status === status) return board;
		  return { ...board, tasks: new Map(board.tasks).set(taskId, { ...task, status }) };
		}
		function createBoardStore(deps = {}) {
		  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
		  const eventSourceFactory = deps.eventSourceFactory ?? ((url) => new EventSource(url));
		  let snapshot = { board: null, lastSeq: -1, connection: "loading", lastSuccessAt: null, error: null, actionError: null };
		  const listeners = /* @__PURE__ */ new Set();
		  let generation = 0;
		  let source = null;
		  let started = false;
		  const commit = (patch) => {
		    snapshot = { ...snapshot, ...patch };
		    for (const listener of [...listeners]) listener();
		  };
		  const resync = async () => {
		    const gen = ++generation;
		    source?.close();
		    source = null;
		    commit({ connection: "loading" });
		    try {
		      const res = await fetchImpl("/kanban/board");
		      if (!res.ok) throw new Error(`board snapshot failed: ${res.status}`);
		      const wire = await res.json();
		      if (gen !== generation) return;
		      commit({
		        board: hydrate(wire),
		        lastSeq: wire.lastSeq,
		        connection: "ready",
		        lastSuccessAt: Date.now(),
		        error: null
		      });
		      installSource(gen, wire.lastSeq);
		    } catch (err) {
		      if (gen !== generation) return;
		      commit({ connection: "error", error: String(err) });
		    }
		  };
		  const installSource = (gen, lastSeq) => {
		    const next = eventSourceFactory(`/kanban/events?after=${lastSeq}`);
		    if (gen !== generation) {
		      next.close();
		      return;
		    }
		    source = next;
		    next.onopen = () => {
		      if (gen !== generation) return;
		      commit({ connection: "ready" });
		    };
		    next.onerror = () => {
		      if (gen !== generation) return;
		      commit({ connection: "reconnecting" });
		    };
		    next.onmessage = (message) => {
		      if (gen !== generation) return;
		      const event = JSON.parse(message.data);
		      if (event.seq <= snapshot.lastSeq) return;
		      if (event.seq === snapshot.lastSeq + 1) {
		        const board = snapshot.board ? applyTo(snapshot.board, event) : snapshot.board;
		        if (board) commit({ board, lastSeq: event.seq });
		        return;
		      }
		      void resync();
		    };
		  };
		  return {
		    async start() {
		      if (started) return;
		      started = true;
		      await resync();
		    },
		    stop() {
		      generation += 1;
		      source?.close();
		      source = null;
		      started = false;
		    },
		    async retry() {
		      if (!started) return;
		      await resync();
		    },
		    subscribe(listener) {
		      listeners.add(listener);
		      return () => {
		        listeners.delete(listener);
		      };
		    },
		    getSnapshot() {
		      return snapshot;
		    },
		    async postAction(action) {
		      const a = action;
		      const type = a.type ?? "";
		      const taskId = a.taskId ?? "";
		      const optimistic = taskId ? OPTIMISTIC_STATUS[type] : void 0;
		      const before = optimistic ? snapshot.board : void 0;
		      const beforeSeq = snapshot.lastSeq;
		      if (before && optimistic) commit({ actionError: null, board: applyOptimistic(before, taskId, optimistic) });
		      try {
		        const res = await fetchImpl("/kanban/action", {
		          method: "POST",
		          headers: { "Content-Type": "application/json" },
		          body: JSON.stringify(action)
		        });
		        const data = await res.json();
		        if (!res.ok || data.ok === false) throw new Error([data.error ?? "action failed", data.detail].filter(Boolean).join(": "));
		        commit({ actionError: null });
		        return data;
		      } catch (err) {
		        const patch = { actionError: { taskId, message: String(err) } };
		        if (before) patch.board = before;
		        commit(patch);
		        if (snapshot.lastSeq !== beforeSeq) void resync();
		        throw err;
		      }
		    }
		  };
		}

		// client/useKanbanBoard.ts
		var import_react = require("react");
		function useKanbanBoard(store) {
		  return (0, import_react.useSyncExternalStore)(store.subscribe, store.getSnapshot, store.getSnapshot);
		}

		// client/KanbanBoard.tsx
		var import_react7 = require("react");

		// src/dispatcher/phase-model.ts
		var MAX_CONTRACT_REVIEW_REWORKS = 3;
		function failureReasonKinds(role) {
		  return role === "pt" ? ["plan-failure"] : ["implementation-failure", "method-revision"];
		}
		var SHA256_PATTERN2 = /^[a-f0-9]{64}$/;
		var REF_KEYS2 = ["id", "revision", "digest"];
		var ARTIFACT_REF_KEYS = ["path", "sha256", "mediaType", "complete"];
		var CONTRACT_REVIEW_KEYS = ["reviewTaskId", "target", "result", "reasonKind"];
		function isRecord2(value) {
		  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
		  const prototype = Object.getPrototypeOf(value);
		  return prototype === Object.prototype || prototype === null;
		}
		function hasExactKeys2(value, keys) {
		  const actual = Reflect.ownKeys(value);
		  return actual.length === keys.length && actual.every((key) => typeof key === "string" && keys.includes(key));
		}
		function nonBlankString(value) {
		  return typeof value === "string" && value.trim().length > 0 && value === value.trim();
		}
		function isRef2(value) {
		  return isRecord2(value) && hasExactKeys2(value, REF_KEYS2) && nonBlankString(value["id"]) && typeof value["revision"] === "number" && Number.isSafeInteger(value["revision"]) && value["revision"] > 0 && typeof value["digest"] === "string" && SHA256_PATTERN2.test(value["digest"]);
		}
		function isArtifactRef(value) {
		  return isRecord2(value) && hasExactKeys2(value, ARTIFACT_REF_KEYS) && nonBlankString(value["path"]) && typeof value["sha256"] === "string" && SHA256_PATTERN2.test(value["sha256"]) && nonBlankString(value["mediaType"]) && value["complete"] === true;
		}
		function reviewTargetOf(value) {
		  if (!isRecord2(value) || !nonBlankString(value["taskId"]) || !isRef2(value["policyRef"]) || !isRef2(value["planRef"])) return null;
		  if (value["kind"] === "plan" && hasExactKeys2(value, ["kind", "taskId", "policyRef", "planRef"])) {
		    return { kind: "plan", taskId: value["taskId"], policyRef: value["policyRef"], planRef: value["planRef"] };
		  }
		  if (value["kind"] === "delivery" && hasExactKeys2(value, ["kind", "taskId", "policyRef", "planRef", "codeDigest"]) && typeof value["codeDigest"] === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value["codeDigest"])) {
		    return {
		      kind: "delivery",
		      taskId: value["taskId"],
		      policyRef: value["policyRef"],
		      planRef: value["planRef"],
		      codeDigest: value["codeDigest"]
		    };
		  }
		  return null;
		}
		function contractReviewOf(event, chainId) {
		  if (event.chainId !== chainId || event.kind !== "contract/review-recorded" || typeof event.taskId !== "string" || !isRecord2(event.payload) || !hasExactKeys2(event.payload, ["chainId", "review"]) || event.payload["chainId"] !== chainId || !isRecord2(event.payload["review"])) return null;
		  const review = event.payload["review"];
		  const reasonKind = review["reasonKind"];
		  if (!hasExactKeys2(review, CONTRACT_REVIEW_KEYS) || !nonBlankString(review["reviewTaskId"]) || event.taskId !== review["reviewTaskId"]) return null;
		  if (reasonKind !== "plan-failure" && reasonKind !== "implementation-failure" && reasonKind !== "method-revision" && reasonKind !== "evidence-supplement" && reasonKind !== "technical-recovery" && reasonKind !== "accepted") return null;
		  const target = reviewTargetOf(review["target"]);
		  if (!target || !isArtifactRef(review["result"])) return null;
		  return { reviewTaskId: review["reviewTaskId"], target, result: review["result"], reasonKind };
		}
		function taskIdentityOf(event, chainId) {
		  if (event.chainId !== chainId || event.kind !== "task/created" || typeof event.taskId !== "string" || !isRecord2(event.payload)) return null;
		  const task = event.payload;
		  if (task["id"] !== event.taskId || task["chainId"] !== chainId || task["assignee"] !== "p" && task["assignee"] !== "d" && task["assignee"] !== "pt" && task["assignee"] !== "dt" || task["mode"] !== "openspec" && task["mode"] !== "execute" && task["mode"] !== "review-plan" && task["mode"] !== "review-impl" || !Array.isArray(task["parents"]) || !task["parents"].every(nonBlankString) || !(task["reworkOfTaskId"] === null || nonBlankString(task["reworkOfTaskId"]))) return null;
		  return {
		    id: event.taskId,
		    assignee: task["assignee"],
		    mode: task["mode"],
		    parents: [...task["parents"]],
		    reworkOfTaskId: task["reworkOfTaskId"]
		  };
		}
		function taskIdentityFor(events, chainId, taskId) {
		  let identity;
		  for (const event of events) {
		    if (event.chainId !== chainId || event.kind !== "task/created") continue;
		    const payloadId = isRecord2(event.payload) ? event.payload["id"] : void 0;
		    if (event.taskId !== taskId && payloadId !== taskId) continue;
		    const candidate = taskIdentityOf(event, chainId);
		    if (!candidate || candidate.id !== taskId) return null;
		    if (identity && JSON.stringify(identity) !== JSON.stringify(candidate)) return null;
		    identity = candidate;
		  }
		  return identity ?? null;
		}
		function taskRootOf(events, chainId, task, assignee, mode) {
		  const visited = /* @__PURE__ */ new Set();
		  let current = task;
		  while (current) {
		    if (current.assignee !== assignee || current.mode !== mode || visited.has(current.id)) return null;
		    visited.add(current.id);
		    if (current.reworkOfTaskId === null) return current.id;
		    current = taskIdentityFor(events, chainId, current.reworkOfTaskId);
		  }
		  return null;
		}
		function terminalReviewOf(events, chainId, reviewTaskId, expectedTargetTaskId) {
		  const terminalEvents = events.filter((event) => event.chainId === chainId && event.taskId === reviewTaskId && isTerminalReviewKind(event.kind));
		  if (terminalEvents.length === 0) return null;
		  let terminalKind;
		  for (const event of terminalEvents) {
		    if (!isRecord2(event.payload) || event.payload["reviewTaskId"] !== reviewTaskId || event.payload["targetTaskId"] !== expectedTargetTaskId) return null;
		    const kind = event.kind;
		    if (terminalKind && terminalKind !== kind) return null;
		    terminalKind = kind;
		  }
		  return terminalKind ?? null;
		}
		function boundContractReviewOf(events, chainId, reviewTaskId, requireTerminal = true) {
		  const candidates = currentReviewEvents(events, chainId, reviewTaskId).filter((event) => {
		    if (event.chainId !== chainId || event.kind !== "contract/review-recorded") return false;
		    const payloadReview = isRecord2(event.payload) && isRecord2(event.payload["review"]) ? event.payload["review"] : null;
		    return event.taskId === reviewTaskId || payloadReview?.["reviewTaskId"] === reviewTaskId;
		  });
		  if (candidates.length === 0) return null;
		  const records = candidates.map((event) => contractReviewOf(event, chainId));
		  if (records.some((record3) => record3 === null)) return null;
		  const first = records[0];
		  const fingerprint = JSON.stringify(first);
		  if (records.some((record3) => JSON.stringify(record3) !== fingerprint)) return null;
		  const target = first.target;
		  const expectedReviewerAssignee = target.kind === "plan" ? "pt" : "dt";
		  const expectedReviewerMode = target.kind === "plan" ? "review-plan" : "review-impl";
		  const expectedTargetAssignee = target.kind === "plan" ? "p" : "d";
		  const expectedTargetMode = target.kind === "plan" ? "openspec" : "execute";
		  const reviewer = taskIdentityFor(events, chainId, reviewTaskId);
		  const targetTask = taskIdentityFor(events, chainId, target.taskId);
		  if (!reviewer || reviewer.assignee !== expectedReviewerAssignee || reviewer.mode !== expectedReviewerMode || reviewer.parents.length !== 1 || reviewer.parents[0] !== target.taskId || !targetTask || targetTask.assignee !== expectedTargetAssignee || targetTask.mode !== expectedTargetMode) return null;
		  const rootTaskId = taskRootOf(events, chainId, targetTask, expectedTargetAssignee, expectedTargetMode);
		  if (!rootTaskId) return null;
		  const terminalKind = terminalReviewOf(events, chainId, reviewTaskId, rootTaskId);
		  if (requireTerminal && !terminalKind) return null;
		  return { record: first, terminalKind };
		}
		function countReviewReworks(events, chainId, role) {
		  const expectedReasons = failureReasonKinds(role);
		  const expectedTarget = role === "pt" ? "plan" : "delivery";
		  const reviewTaskIds = /* @__PURE__ */ new Set();
		  for (const event of events) {
		    if (event.chainId !== chainId || event.kind !== "contract/review-recorded") continue;
		    if (typeof event.taskId === "string") reviewTaskIds.add(event.taskId);
		    const review = isRecord2(event.payload) && isRecord2(event.payload["review"]) ? event.payload["review"] : null;
		    if (review && nonBlankString(review["reviewTaskId"])) reviewTaskIds.add(review["reviewTaskId"]);
		  }
		  return [...reviewTaskIds].filter((reviewTaskId) => {
		    const bound = boundContractReviewOf(events, chainId, reviewTaskId);
		    return bound?.terminalKind === "review/failed" && expectedReasons.includes(bound.record.reasonKind) && bound.record.target.kind === expectedTarget;
		  }).length;
		}

		// src/dispatcher/runtime-view.ts
		var TERMINAL = ["done", "archived"];
		function lifecycleOf(task) {
		  return task.status;
		}
		function latestInterruption(state, target) {
		  const key = runtimeTargetKey(target);
		  const current = state.runtime.currentByTarget.get(key);
		  if (!current?.interruptionId) return null;
		  const interruption = state.runtime.interruptions.get(current.interruptionId);
		  return interruption ?? null;
		}
		function identityOf(state, target) {
		  const current = state.runtime.currentByTarget.get(runtimeTargetKey(target));
		  if (!current?.attemptId || current.interruptionId) return null;
		  for (const attempt of state.runtime.attempts.values()) {
		    if (attempt.identity.roundId === current.roundId && attempt.identity.attemptId === current.attemptId && runtimeTargetKey(attempt.identity.target) === runtimeTargetKey(target) && attempt.status === "active") {
		      return attempt.identity;
		    }
		  }
		  return null;
		}
		function buildRuntimeView(state, task) {
		  const chain = state.chains.get(task.chainId);
		  const v2 = chain?.executionContractVersion === 2 && state.runtime.adoptedChains.has(chain.id);
		  const target = { kind: "task", chainId: task.chainId, taskId: task.id };
		  const lifecycle = lifecycleOf(task);
		  const ownStop = v2 ? latestInterruption(state, target) : null;
		  const terminalGate = v2 && !ownStop ? runtimeTerminalReviewGate(state, task) : null;
		  const reviewGate = v2 && chain?.status === "executing" ? terminalGate : null;
		  const stop = ownStop ?? reviewGate?.stop ?? null;
		  const identity = v2 ? identityOf(state, target) : null;
		  const actions = [];
		  const sessionGone = !!ownStop && !!ownStop.identity && ownStop.identity.sessionId === task.sessionId && /session-(missing|identity-unknown):/.test(ownStop.detail);
		  const rotationEvent = v2 && lifecycle === "interrupted" && ownStop && ownStop.identity && ownStop.identity.sessionId !== task.sessionId ? [...state.events].reverse().find((event) => event.kind === "task/session-rotated" && event.taskId === task.id && typeof event.payload["requestId"] === "string" && ![...state.runtime.continueReceipts.values()].some((receipt) => receipt.controlRef === "board:" + event.payload["requestId"] && receipt.roundId !== null)) : void 0;
		  if (v2 && chain?.status === "executing" && lifecycle === "interrupted" && ownStop && rotationEvent) {
		    const requestId = String(rotationEvent.payload["requestId"]);
		    actions.push({
		      kind: "rotate-session",
		      target,
		      interruptionId: ownStop.id,
		      sessionId: ownStop.identity.sessionId,
		      ...requestId ? { requestId } : {}
		    });
		  } else if (v2 && chain?.status === "executing" && lifecycle === "interrupted" && ownStop && sessionGone) {
		    actions.push({
		      kind: "rotate-session",
		      target,
		      interruptionId: ownStop.id,
		      sessionId: task.sessionId
		    });
		  } else if (v2 && chain?.status === "executing" && lifecycle === "interrupted" && ownStop && (ownStop.identity || canCheckEmptyRound(state, task, ownStop)) && runtimeContinuationWindowReady(state, target, ownStop)) {
		    const grantsWindow = ownStop.code === "green-limit" || ownStop.code === "rework-limit" ? runtimeLimitGateState(state, target, ownStop).status === "active" : void 0;
		    actions.push({
		      kind: "continue",
		      target,
		      interruptionId: ownStop.id,
		      noteOptional: true,
		      ...grantsWindow === void 0 ? {} : { grantsWindow }
		    });
		  } else if (v2 && chain?.status === "executing" && lifecycle === "done" && reviewGate) {
		    const grantsWindow = runtimeLimitGateState(state, reviewGate.target, reviewGate.stop).status === "active";
		    actions.push({
		      kind: "continue",
		      target: reviewGate.target,
		      interruptionId: reviewGate.stop.id,
		      noteOptional: true,
		      grantsWindow
		    });
		  } else if (v2 && lifecycle === "blocked") {
		    const block = state.events.findLast((event) => event.taskId === task.id && event.kind === "task/blocked");
		    if (chain?.status === "executing" && block && task.blockedEpochId && recoveryAdapter(state, task, block) !== "unsupported") {
		      actions.push({ kind: "disposition", target, dispositions: ["continue"], reasonRequired: true });
		    }
		  }
		  if (v2 && !TERMINAL.includes(lifecycle) && lifecycle !== "blocked") {
		    actions.push({ kind: "comment", target });
		  }
		  if (actions.length === 0) actions.push({ kind: "none" });
		  const activity = activityOf(lifecycle, stop, identity);
		  const waitingFor = v2 ? upstreamWaitOf(state, task) : null;
		  return {
		    chainId: task.chainId,
		    taskId: task.id,
		    lifecycle,
		    activity,
		    stop: stop ? {
		      code: stop.code,
		      category: stop.category,
		      confidence: stop.confidence,
		      detail: stop.detail,
		      evidenceRefs: [...stop.evidenceRefs]
		    } : null,
		    actions,
		    delivery: {
		      role: task.assignee,
		      mode: task.mode,
		      delivered: lifecycle === "done",
		      reviewStatus: task.reviewStatus
		    },
		    v2,
		    identity,
		    waitingFor
		  };
		}
		function upstreamWaitOf(state, task) {
		  if (TERMINAL.includes(task.status) || task.status === "blocked") return null;
		  for (const parentId of task.parents) {
		    const parent = state.tasks.get(parentId);
		    if (!parent || parent.chainId !== task.chainId) continue;
		    if (parent.status !== "blocked" && parent.status !== "interrupted") continue;
		    const target = { kind: "task", chainId: parent.chainId, taskId: parent.id };
		    const interruption = latestInterruption(state, target);
		    return {
		      taskId: parent.id,
		      lifecycle: parent.status,
		      stop: interruption ? {
		        code: interruption.code,
		        category: interruption.category,
		        confidence: interruption.confidence,
		        detail: interruption.detail,
		        evidenceRefs: [...interruption.evidenceRefs]
		      } : null
		    };
		  }
		  return null;
		}
		function activityOf(lifecycle, stop, identity) {
		  switch (lifecycle) {
		    case "todo":
		      return "\u5F85\u529E";
		    case "ready":
		      return "\u5C31\u7EEA";
		    case "running":
		      return identity ? "\u6267\u884C\u4E2D" : "\u542F\u52A8\u51C6\u5907";
		    case "interrupted":
		      return stop ? `\u6267\u884C\u4E2D\u65AD\uFF08${stop.detail}\uFF09` : "\u6267\u884C\u4E2D\u65AD";
		    case "blocked":
		      return "\u53D7\u963B";
		    case "done":
		      return "\u5B8C\u6210";
		    case "failed":
		      return "\u5931\u8D25";
		    case "archived":
		      return "\u5DF2\u5F52\u6863";
		  }
		}

		// client/workflow-model.ts
		var CHAIN_FILTERS = ["executing", "awaiting-merge-confirm", "blocked", "failed", "completed"];
		var CHAIN_FILTER_LABEL = {
		  executing: "\u6267\u884C\u4E2D",
		  "awaiting-merge-confirm": "\u5408\u5165\u5F85\u5904\u7406",
		  blocked: "\u963B\u585E",
		  failed: "\u5931\u8D25",
		  completed: "\u5DF2\u5B8C\u6210"
		};
		function chainFilterStateOf(chain, chainTasks) {
		  const archived = chain.status === "aborted" || chainTasks.length > 0 && chainTasks.every((t) => t.status === "archived");
		  const blocked = chain.status === "blocked" || chainTasks.some((t) => t.status === "blocked");
		  const failed = chainTasks.some((t) => t.status === "failed");
		  return {
		    executing: (chain.status === "executing" || chain.status === "awaiting-human-acceptance") && !blocked && !failed,
		    awaitingMergeConfirm: chain.status === "awaiting-merge-confirm",
		    blocked,
		    failed,
		    completed: chain.status === "completed" || chain.status === "aborted" || archived,
		    archived
		  };
		}
		function blockCategoryLabel(category) {
		  if (category === "correctable-exhausted") return "\u53EF\u81EA\u4FEE\u5931\u8D25\u672A\u6539\u5B8C";
		  if (category === "environment") return "\u73AF\u5883\u4E0D\u53EF\u7528";
		  if (category === "role-reported") return "\u89D2\u8272\u4E3B\u52A8\u4E0A\u62A5";
		  if (category === "guard-exhausted") return "\u62A4\u680F\u5DF2\u8017\u5C3D";
		  if (category === "plan-revision-required") return "\u9700\u4FEE\u8BA2\u5DF2\u6279\u51C6\u8BA1\u5212";
		  return "\u672A\u5206\u7C7B";
		}
		function blockOwnerLabel(owner) {
		  if (owner === "agent") return "\u89D2\u8272\u81EA\u5DF1";
		  if (owner === "human-env") return "\u4EBA\u5DE5\u73AF\u5883";
		  if (owner === "human-decision") return "\u5F85\u4EBA\u5DE5\u51B3\u7B56";
		  if (owner === "upstream") return "\u4E0A\u6E38\u4EFB\u52A1";
		  return "\u8D23\u4EFB\u65B9\u672A\u77E5";
		}
		function blockDispositionLabel(disposition) {
		  if (disposition === "continue") return "\u7EE7\u7EED\u4FEE";
		  if (disposition === "external-fixed") return "\u5916\u90E8\u5DF2\u4FEE\u590D";
		  if (disposition === "redirect") return "\u6362\u65B9\u5411";
		  if (disposition === "abandon") return "\u653E\u5F03\u91CD\u5EFA";
		  return "\u672A\u8BB0\u5F55";
		}
		function isRecord3(value) {
		  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
		  const prototype = Object.getPrototypeOf(value);
		  return prototype === Object.prototype || prototype === null;
		}
		function hasExactKeys3(value, keys) {
		  const actual = Reflect.ownKeys(value);
		  return actual.length === keys.length && actual.every((key) => typeof key === "string" && keys.includes(key));
		}
		function hasKeys(value, keys) {
		  return keys.every((key) => Object.hasOwn(value, key));
		}
		function stableJson(value) {
		  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? String(value);
		  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
		  const record3 = value;
		  return `{${Object.keys(record3).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record3[key])}`).join(",")}}`;
		}
		function sameValue(left, right) {
		  return stableJson(left) === stableJson(right);
		}
		function nonBlank(value) {
		  return typeof value === "string" && value.trim().length > 0;
		}
		function refOf(value) {
		  if (!isRecord3(value) || !hasExactKeys3(value, ["id", "revision", "digest"]) || !nonBlank(value["id"]) || !Number.isSafeInteger(value["revision"]) || value["revision"] <= 0 || typeof value["digest"] !== "string" || !/^[a-f0-9]{64}$/.test(value["digest"])) return null;
		  return { id: value["id"], revision: value["revision"], digest: value["digest"] };
		}
		function artifactRefOf(value, requireComplete = false) {
		  return isRecord3(value) && hasExactKeys3(value, ["path", "sha256", "mediaType", "complete"]) && nonBlank(value["path"]) && typeof value["sha256"] === "string" && /^[a-f0-9]{64}$/.test(value["sha256"]) && nonBlank(value["mediaType"]) && typeof value["complete"] === "boolean" && (!requireComplete || value["complete"] === true);
		}
		function evidenceRefOf(value) {
		  return isRecord3(value) && hasExactKeys3(value, ["id", "artifact"]) && nonBlank(value["id"]) && artifactRefOf(value["artifact"]);
		}
		function codeStateOf(value) {
		  if (!isRecord3(value) || !hasExactKeys3(value, ["repo", "worktreeDir", "branch", "headSha", "inputDigest", "inputs", "inputCoverage"])) return false;
		  const repo = value["repo"];
		  const inputs = value["inputs"];
		  if (!isRecord3(repo) || !hasKeys(repo, ["repoDir", "commonGitDir", "baselineSha", "targetBranch"]) || !nonBlank(repo["repoDir"]) || !(repo["commonGitDir"] === null || nonBlank(repo["commonGitDir"])) || !(repo["baselineSha"] === null || nonBlank(repo["baselineSha"])) || !nonBlank(repo["targetBranch"]) || !nonBlank(value["worktreeDir"]) || !nonBlank(value["branch"]) || !(value["headSha"] === null || nonBlank(value["headSha"])) || typeof value["inputDigest"] !== "string" || !/^[a-f0-9]{64}$/.test(value["inputDigest"]) || !Array.isArray(inputs) || inputs.length === 0 || !inputs.every((input) => artifactRefOf(input)) || !["complete", "partial"].includes(String(value["inputCoverage"]))) return false;
		  if (value["inputCoverage"] === "complete" && !inputs.every((input) => artifactRefOf(input, true))) return false;
		  try {
		    return canonicalDigest({
		      repo,
		      worktreeDir: value["worktreeDir"],
		      branch: value["branch"],
		      inputs,
		      inputCoverage: value["inputCoverage"]
		    }) === value["inputDigest"];
		  } catch {
		    return false;
		  }
		}
		function sameRef2(left, right) {
		  return left.id === right.id && left.revision === right.revision && left.digest === right.digest;
		}
		function latestPlanAdoption(events, chainId) {
		  const event = [...events].filter((value) => value.chainId === chainId && value.kind === "contract/plan-adopted").sort((left, right) => left.seq - right.seq).at(-1);
		  if (!event || !hasExactKeys3(event.payload, ["chainId", "planRef", "expectedPolicyRef", "expectedPlanRef", "basisRefs", "budgetSnapshot", "obligationBindings"]) || event.payload["chainId"] !== chainId || !(event.payload["expectedPlanRef"] === null || refOf(event.payload["expectedPlanRef"])) || !Array.isArray(event.payload["basisRefs"]) || event.payload["basisRefs"].length === 0 || !event.payload["basisRefs"].every(nonBlank)) return null;
		  const expectedPolicyRef = refOf(event.payload["expectedPolicyRef"]);
		  const planRef = refOf(event.payload["planRef"]);
		  const priorPlanRef = event.payload["expectedPlanRef"] === null ? null : refOf(event.payload["expectedPlanRef"]);
		  let policyRef = expectedPolicyRef;
		  if (priorPlanRef) {
		    const proposed = [...events].reverse().find((candidate) => {
		      if (candidate.chainId !== chainId || candidate.kind !== "contract/plan-proposed" || !isRecord3(candidate.payload)) return false;
		      const plan2 = candidate.payload["plan"];
		      return isRecord3(plan2) && refOf(plan2["ref"]) !== null && sameRef2(refOf(plan2["ref"]), planRef);
		    });
		    const plan = proposed && isRecord3(proposed.payload) && isRecord3(proposed.payload["plan"]) ? proposed.payload["plan"] : null;
		    policyRef = plan && isRecord3(plan["body"]) ? refOf(plan["body"]["policyRef"]) : null;
		  }
		  const budget = event.payload["budgetSnapshot"];
		  const rawBindings = event.payload["obligationBindings"];
		  if (!policyRef || !planRef || !isRecord3(budget) || !Array.isArray(rawBindings)) return null;
		  const obligationBindings = [];
		  const itemIds = /* @__PURE__ */ new Set();
		  const obligations = /* @__PURE__ */ new Set();
		  for (const value of rawBindings) {
		    if (!isRecord3(value) || !hasExactKeys3(value, ["itemId", "obligationIds", "basisRefs"]) || !nonBlank(value["itemId"]) || itemIds.has(value["itemId"]) || !Array.isArray(value["obligationIds"]) || value["obligationIds"].length === 0 || !value["obligationIds"].every(nonBlank) || !Array.isArray(value["basisRefs"]) || value["basisRefs"].length === 0 || !value["basisRefs"].every(nonBlank)) return null;
		    itemIds.add(value["itemId"]);
		    for (const id of value["obligationIds"]) obligations.add(id);
		    obligationBindings.push({ itemId: value["itemId"], obligationIds: [...value["obligationIds"]], basisRefs: [...value["basisRefs"]] });
		  }
		  const budgetEntries = Object.entries(budget);
		  if (budgetEntries.length !== obligations.size || budgetEntries.some(([id, limit]) => !obligations.has(id) || !Number.isSafeInteger(limit) || limit <= 0) || [...obligations].some((id) => !Object.hasOwn(budget, id))) return null;
		  return { policyRef, planRef, budget, obligationBindings };
		}
		function planGreenBudget(adoption) {
		  if (!adoption?.budget) return null;
		  const entries = Object.entries(adoption.budget);
		  if (entries.length !== 1) return null;
		  const [obligationId, limit] = entries[0];
		  if (!nonBlank(obligationId) || !Number.isSafeInteger(limit) || limit <= 0) return null;
		  return { obligationId, limit };
		}
		function greenFailureEntries(events, chainId, adoption, attempts) {
		  const eventsById = /* @__PURE__ */ new Map();
		  const entriesById = /* @__PURE__ */ new Map();
		  const runObligations = /* @__PURE__ */ new Set();
		  for (const event of events) {
		    if (event.chainId !== chainId || event.kind !== "contract/failure-ledger-recorded") continue;
		    if (!hasExactKeys3(event.payload, ["chainId", "entry"]) || event.payload["chainId"] !== chainId || !isRecord3(event.payload["entry"])) return null;
		    const value = event.payload["entry"];
		    if (!hasExactKeys3(value, ["id", "chainId", "obligationId", "runId", "action", "debitId", "assessmentId", "basisRefs", "correctionApprovalId"]) || value["chainId"] !== chainId || !nonBlank(value["id"]) || !nonBlank(value["obligationId"]) || !nonBlank(value["runId"]) || !nonBlank(value["assessmentId"]) || value["action"] !== "debit" && value["action"] !== "void" || !Array.isArray(value["basisRefs"]) || value["basisRefs"].length === 0 || !value["basisRefs"].every(nonBlank) || new Set(value["basisRefs"]).size !== value["basisRefs"].length || !(value["debitId"] === null || nonBlank(value["debitId"])) || !(value["correctionApprovalId"] === null || nonBlank(value["correctionApprovalId"]))) return null;
		    const entry = value;
		    const prior = entriesById.get(entry.id);
		    if (prior && !sameValue(prior, entry)) return null;
		    if (!prior) {
		      entriesById.set(entry.id, entry);
		      eventsById.set(entry.id, event);
		    }
		  }
		  const entries = [...entriesById.values()];
		  for (const entry of entries) {
		    if (entry.action !== "debit") continue;
		    if (entry.debitId !== null || entry.correctionApprovalId !== null) return null;
		    const attemptMatches = attempts.filter((attempt2) => attempt2.run?.id === entry.runId);
		    if (attemptMatches.length !== 1) return null;
		    const attempt = attemptMatches[0];
		    const run = attempt.run;
		    const debitEvent = eventsById.get(entry.id);
		    const assessment = assessmentForRun(events, chainId, run);
		    const binding = adoption.obligationBindings.find((value) => value.itemId === run.itemId);
		    const evidenceById = new Map((assessment?.evidenceRefs ?? []).map((value) => [value.id, value]));
		    const process2 = run.process;
		    if (debitEvent.taskId !== run.taskId || attempt.taskId !== run.taskId || attempt.state !== "running" || !sameRef2(run.planRef, adoption.planRef) || !sameRef2(run.policyRef, adoption.policyRef) || !binding || !binding.obligationIds.includes(entry.obligationId) || binding.basisRefs.length === 0 || !run.obligationIds.includes(entry.obligationId) || process2.exitCode === null || process2.exitCode === 0 || process2.signal !== null || process2.timedOut || process2.aborted || process2.infrastructureError !== null || !sameValue(run.before, run.after) || run.before.inputCoverage !== "complete" || !run.before.inputs.every((input) => input.complete) || !assessment || assessment.producer !== "system-adapter" || assessment.category !== "true-test-failure" || entry.assessmentId !== assessment.id || assessment.authorTaskId !== null || assessment.authorSessionId !== run.sessionId || !assessment.failureObligationIds.includes(entry.obligationId) || assessment.caseCount === null || assessment.caseCount <= 0 || assessment.evidenceRefs.length === 0 || !entry.basisRefs.every((ref) => evidenceById.get(ref)?.artifact.complete === true)) return null;
		    const key = `${entry.runId}:${entry.obligationId}`;
		    if (runObligations.has(key)) return null;
		    runObligations.add(key);
		  }
		  const voided = /* @__PURE__ */ new Set();
		  for (const entry of entries) {
		    if (entry.action !== "void") continue;
		    const debit = entry.debitId ? entriesById.get(entry.debitId) : null;
		    const debitEvent = entry.debitId ? eventsById.get(entry.debitId) : null;
		    const voidEvent = eventsById.get(entry.id);
		    if (!entry.debitId || !debit || debit.action !== "debit" || !debitEvent || debit.chainId !== entry.chainId || debit.obligationId !== entry.obligationId || !entry.correctionApprovalId || voidEvent.taskId !== null && voidEvent.taskId !== debitEvent.taskId || voided.has(entry.debitId)) return null;
		    const approvals = events.filter((event) => event.chainId === chainId && event.kind === "contract/failure-correction-approved" && isRecord3(event.payload["approval"]) && event.payload["approval"]["id"] === entry.correctionApprovalId);
		    if (approvals.length !== 1) return null;
		    const approvalEvent = approvals[0];
		    const approval = approvalEvent.payload["approval"];
		    const debitIds = approvalEvent.payload["debitIds"];
		    const context = isRecord3(approval) ? approval["context"] : null;
		    if (!hasExactKeys3(approvalEvent.payload, ["chainId", "approval", "debitIds"]) || approvalEvent.payload["chainId"] !== chainId || approvalEvent.taskId !== null || !isRecord3(approval) || !hasExactKeys3(approval, ["id", "requestId", "candidateDigest", "context", "decision", "source", "answeredAt"]) || !nonBlank(approval["requestId"]) || typeof approval["candidateDigest"] !== "string" || !/^[a-f0-9]{64}$/.test(approval["candidateDigest"]) || approval["decision"] !== "approved" || approval["source"] !== "userQuestions" || !Number.isFinite(approval["answeredAt"]) || approval["answeredAt"] < 0 || !isRecord3(context) || !hasExactKeys3(context, ["kind", "chainId", "obligationId", "debitIds"]) || context["kind"] !== "budget-correction" || context["chainId"] !== chainId || context["obligationId"] !== entry.obligationId || !Array.isArray(debitIds) || !debitIds.every(nonBlank) || new Set(debitIds).size !== debitIds.length || !sameValue(context["debitIds"], debitIds) || !debitIds.includes(entry.debitId) || approvalEvent.seq >= voidEvent.seq || debitEvent.seq >= approvalEvent.seq) return null;
		    for (const debitId of debitIds) {
		      const approved = entriesById.get(debitId);
		      if (!approved || approved.action !== "debit" || approved.chainId !== chainId || approved.obligationId !== entry.obligationId) return null;
		    }
		    voided.add(entry.debitId);
		  }
		  return entries;
		}
		function taskIdentityFromEvents(events, chainId, taskId) {
		  let identity = null;
		  for (const event of events) {
		    if (event.chainId !== chainId || event.kind !== "task/created") continue;
		    const created = event.payload;
		    if (event.taskId !== taskId && created["id"] !== taskId) continue;
		    if (event.taskId !== taskId || created["chainId"] !== chainId || created["id"] !== taskId || !nonBlank(created["assignee"]) || !nonBlank(created["mode"]) || !Array.isArray(created["parents"]) || !created["parents"].every(nonBlank) || !(created["reworkOfTaskId"] === null || nonBlank(created["reworkOfTaskId"]))) return null;
		    const candidate = {
		      id: taskId,
		      assignee: created["assignee"],
		      mode: created["mode"],
		      parents: [...created["parents"]],
		      reworkOfTaskId: created["reworkOfTaskId"]
		    };
		    if (identity && !sameValue(identity, candidate)) return null;
		    identity = candidate;
		  }
		  return identity;
		}
		function taskRootIdFromEvents(events, chainId, task, assignee, mode) {
		  const visited = /* @__PURE__ */ new Set();
		  let current = task;
		  while (current) {
		    if (current.assignee !== assignee || current.mode !== mode || visited.has(current.id)) return null;
		    visited.add(current.id);
		    if (current.reworkOfTaskId === null) return current.id;
		    current = taskIdentityFromEvents(events, chainId, current.reworkOfTaskId);
		  }
		  return null;
		}
		function reviewCouldBelongToRole(event, events, chainId, role) {
		  const targetKind = role === "pt" ? "plan" : "delivery";
		  const review = isRecord3(event.payload["review"]) ? event.payload["review"] : null;
		  if (review && isRecord3(review["target"]) && review["target"]["kind"] === targetKind) return true;
		  const taskId = review && nonBlank(review["reviewTaskId"]) ? review["reviewTaskId"] : event.taskId;
		  return nonBlank(taskId) && taskIdentityFromEvents(events, chainId, taskId)?.assignee === role;
		}
		function reviewRoundsOf(events, chainId, role) {
		  const targetKind = role === "pt" ? "plan" : "delivery";
		  const records = /* @__PURE__ */ new Map();
		  let found = false;
		  for (const event of events) {
		    if (event.chainId !== chainId || event.kind !== "contract/review-recorded") continue;
		    if (!reviewCouldBelongToRole(event, events, chainId, role)) continue;
		    found = true;
		    const review = event.payload["review"];
		    if (!hasExactKeys3(event.payload, ["chainId", "review"]) || event.payload["chainId"] !== chainId || !isRecord3(review) || !hasExactKeys3(review, ["reviewTaskId", "target", "result", "reasonKind"]) || !nonBlank(review["reviewTaskId"]) || event.taskId !== review["reviewTaskId"] || !isRecord3(review["target"]) || review["target"]["kind"] !== targetKind || !hasExactKeys3(review["target"], targetKind === "plan" ? ["kind", "taskId", "policyRef", "planRef"] : ["kind", "taskId", "policyRef", "planRef", "codeDigest"]) || !nonBlank(review["target"]["taskId"]) || !refOf(review["target"]["policyRef"]) || !refOf(review["target"]["planRef"]) || targetKind === "delivery" && (typeof review["target"]["codeDigest"] !== "string" || !/^[a-f0-9]{64}$/.test(review["target"]["codeDigest"])) || !["plan-failure", "implementation-failure", "method-revision", "evidence-supplement", "technical-recovery", "accepted"].includes(String(review["reasonKind"])) || !artifactRefOf(review["result"], true)) return null;
		    const reviewTaskId = review["reviewTaskId"];
		    const targetTaskId = review["target"]["taskId"];
		    const reviewer = taskIdentityFromEvents(events, chainId, reviewTaskId);
		    const target = taskIdentityFromEvents(events, chainId, targetTaskId);
		    const reviewerMode = role === "pt" ? "review-plan" : "review-impl";
		    const targetAssignee = role === "pt" ? "p" : "d";
		    const targetMode = role === "pt" ? "openspec" : "execute";
		    if (!reviewer || reviewer.assignee !== role || reviewer.mode !== reviewerMode || reviewer.parents.length !== 1 || reviewer.parents[0] !== targetTaskId || !target || target.assignee !== targetAssignee || target.mode !== targetMode) return null;
		    const targetRootTaskId = taskRootIdFromEvents(events, chainId, target, targetAssignee, targetMode);
		    if (!targetRootTaskId) return null;
		    const fingerprint = stableJson(review);
		    const prior = records.get(reviewTaskId);
		    if (prior && prior !== fingerprint) return null;
		    records.set(reviewTaskId, fingerprint);
		    const terminals = events.filter((candidate) => candidate.chainId === chainId && ["review/passed", "review/failed", "review/gave-up", "review/waived"].includes(candidate.kind) && (candidate.taskId === reviewTaskId || candidate.payload["reviewTaskId"] === reviewTaskId));
		    if (terminals.length === 0) return null;
		    const terminalFingerprints = /* @__PURE__ */ new Set();
		    let terminalKind = null;
		    for (const terminal of terminals) {
		      const passedOrFailed = terminal.kind === "review/passed" || terminal.kind === "review/failed";
		      const allowed = passedOrFailed ? ["reviewTaskId", "targetTaskId", "evidence"] : terminal.kind === "review/waived" && Object.hasOwn(terminal.payload, "reworkTaskId") ? ["reviewTaskId", "targetTaskId", "reason", "reworkTaskId", ...Object.hasOwn(terminal.payload, "followupReviewTaskId") ? ["followupReviewTaskId"] : []] : terminal.kind === "review/waived" && Object.hasOwn(terminal.payload, "followupReviewTaskId") ? ["reviewTaskId", "targetTaskId", "reason", "followupReviewTaskId"] : ["reviewTaskId", "targetTaskId", "reason"];
		      if (terminal.taskId !== reviewTaskId || terminal.payload["reviewTaskId"] !== reviewTaskId || !hasExactKeys3(terminal.payload, allowed) || !nonBlank(terminal.payload["targetTaskId"]) || terminal.payload["targetTaskId"] !== targetRootTaskId || (terminal.kind === "review/gave-up" || terminal.kind === "review/waived") && !nonBlank(terminal.payload["reason"]) || passedOrFailed && (!isRecord3(terminal.payload["evidence"]) || terminal.payload["evidence"]["verdict"] !== (terminal.kind === "review/passed" ? "pass" : "fail") || !Array.isArray(terminal.payload["evidence"]["issues"]))) return null;
		      if (terminalKind !== null && terminalKind !== terminal.kind) return null;
		      terminalKind = terminal.kind;
		      terminalFingerprints.add(stableJson({ kind: terminal.kind, payload: terminal.payload }));
		    }
		    if (terminalFingerprints.size !== 1) return null;
		  }
		  return found && records.size > 0 ? countReviewReworks(events, chainId, role) : null;
		}
		function nextHandlerOf(task, events) {
		  const next = /* @__PURE__ */ new Map();
		  for (const event of events) {
		    if (event.chainId !== task.chainId || event.kind !== "task/created") continue;
		    const created = event.payload;
		    if (!Array.isArray(created["parents"]) || !created["parents"].includes(task.id)) continue;
		    const id = created["id"];
		    const assignee2 = created["assignee"];
		    if (created["chainId"] !== task.chainId || event.taskId !== id || !nonBlank(id) || !["v", "p", "pt", "w", "d", "dt"].includes(String(assignee2))) return null;
		    const candidate = { assignee: assignee2, fingerprint: stableJson({ assignee: assignee2, parents: created["parents"] }) };
		    const prior = next.get(id);
		    if (prior && !sameValue(prior, candidate)) return null;
		    next.set(id, candidate);
		  }
		  if (next.size !== 1) return null;
		  const [taskId, { assignee }] = [...next.entries()][0];
		  return { taskId, assignee };
		}
		function runIntentOf(event, chainId) {
		  const checkpoint = event.kind === "contract/run-checkpoint";
		  if (event.kind !== "contract/run-requested" && !checkpoint || event.chainId !== chainId || !hasExactKeys3(event.payload, checkpoint ? ["chainId", "pending"] : ["chainId", "request", "before", "requestedAt", "effectiveTimeoutMs"]) || event.payload["chainId"] !== chainId) return null;
		  const pending = checkpoint ? event.payload["pending"] : {
		    request: event.payload["request"],
		    before: event.payload["before"],
		    requestedAt: event.payload["requestedAt"],
		    effectiveTimeoutMs: event.payload["effectiveTimeoutMs"],
		    state: "requested"
		  };
		  if (!isRecord3(pending) || !hasExactKeys3(pending, ["request", "before", "requestedAt", "effectiveTimeoutMs", "state"]) || !isRecord3(pending["request"])) return null;
		  const resolved = pending["request"];
		  const request = isRecord3(resolved["request"]) ? resolved["request"] : null;
		  if (!hasExactKeys3(resolved, ["request", "argv", "cwd", "command", "sourceArtifacts", "selectedFiles", "environmentRef"]) || !request || !hasExactKeys3(request, ["requestId", "chainId", "taskId", "itemId", "origin", "expectedPolicyRef", "expectedPlanRef", "selectedFiles"])) return null;
		  const policyRef = refOf(request["expectedPolicyRef"]);
		  const planRef = refOf(request["expectedPlanRef"]);
		  const before = pending["before"];
		  const argv = resolved["argv"];
		  const selectedFiles = request["selectedFiles"];
		  if (!nonBlank(request["requestId"]) || request["chainId"] !== chainId || !nonBlank(request["taskId"]) || event.taskId !== request["taskId"] || !nonBlank(request["itemId"]) || !["d-gate", "red-capture", "dt-recheck"].includes(String(request["origin"])) || !policyRef || !planRef || !isRecord3(before) || !codeStateOf(before) || !Array.isArray(argv) || argv.length === 0 || !argv.every(nonBlank) || !Array.isArray(selectedFiles) || !selectedFiles.every(nonBlank) || !sameValue(resolved["selectedFiles"], selectedFiles) || !nonBlank(resolved["cwd"]) || !nonBlank(resolved["command"]) || !Array.isArray(resolved["sourceArtifacts"]) || !resolved["sourceArtifacts"].every((value) => artifactRefOf(value)) || !artifactRefOf(resolved["environmentRef"]) || !Number.isFinite(pending["requestedAt"]) || pending["requestedAt"] < 0 || !Number.isSafeInteger(pending["effectiveTimeoutMs"]) || pending["effectiveTimeoutMs"] <= 0 || !["requested", "running", "interrupted"].includes(String(pending["state"]))) return null;
		  return {
		    requestId: request["requestId"],
		    taskId: request["taskId"],
		    planRef,
		    policyRef,
		    itemId: request["itemId"],
		    origin: request["origin"],
		    identity: stableJson({ ...pending, state: "requested" }),
		    before,
		    argv: [...argv],
		    cwd: resolved["cwd"],
		    requestedAt: pending["requestedAt"],
		    state: pending["state"],
		    seq: event.seq,
		    checkpointed: checkpoint,
		    run: null
		  };
		}
		function runFromEvent(event, chainId) {
		  if (event.chainId !== chainId || event.kind !== "contract/run-recorded" || !hasExactKeys3(event.payload, ["chainId", "run"]) || event.payload["chainId"] !== chainId || !isRecord3(event.payload["run"])) return null;
		  const value = event.payload["run"];
		  if (!hasExactKeys3(value, ["id", "requestId", "chainId", "taskId", "sessionId", "policyRef", "planRef", "itemId", "obligationIds", "origin", "argv", "cwd", "before", "after", "startedAt", "endedAt", "process", "stdout", "stderr"]) || !["id", "requestId", "chainId", "taskId", "sessionId", "itemId"].every((key) => nonBlank(value[key])) || value["chainId"] !== chainId || event.taskId !== value["taskId"] || !["d-gate", "red-capture", "dt-recheck"].includes(String(value["origin"])) || !refOf(value["policyRef"]) || !refOf(value["planRef"]) || !Array.isArray(value["obligationIds"]) || !value["obligationIds"].length || !value["obligationIds"].every(nonBlank) || new Set(value["obligationIds"]).size !== value["obligationIds"].length || !Array.isArray(value["argv"]) || !value["argv"].length || !value["argv"].every(nonBlank) || !nonBlank(value["cwd"]) || !isRecord3(value["before"]) || !isRecord3(value["after"]) || !codeStateOf(value["before"]) || !codeStateOf(value["after"]) || !artifactRefOf(value["stdout"]) || !artifactRefOf(value["stderr"]) || !Number.isFinite(value["startedAt"]) || !Number.isFinite(value["endedAt"]) || value["endedAt"] < value["startedAt"] || !isRecord3(value["process"]) || !hasExactKeys3(value["process"], ["exitCode", "signal", "timedOut", "aborted", "infrastructureError"])) return null;
		  const process2 = value["process"];
		  if (!(process2["exitCode"] === null || Number.isSafeInteger(process2["exitCode"])) || !(process2["signal"] === null || nonBlank(process2["signal"])) || typeof process2["timedOut"] !== "boolean" || typeof process2["aborted"] !== "boolean" || !(process2["infrastructureError"] === null || nonBlank(process2["infrastructureError"]))) return null;
		  return value;
		}
		function runHistoryOf(events, chainId, adoption) {
		  const attempts = /* @__PURE__ */ new Map();
		  const runIds = /* @__PURE__ */ new Map();
		  const ordered = events.filter((event) => event.chainId === chainId && (event.kind === "contract/run-requested" || event.kind === "contract/run-checkpoint" || event.kind === "contract/run-recorded")).sort((left, right) => left.seq - right.seq);
		  for (const event of ordered) {
		    if (event.kind === "contract/run-requested" || event.kind === "contract/run-checkpoint") {
		      const intent = runIntentOf(event, chainId);
		      if (!intent) return null;
		      if (intent.origin !== "d-gate") continue;
		      if (!sameRef2(intent.planRef, adoption.planRef) || !sameRef2(intent.policyRef, adoption.policyRef)) return null;
		      const prior2 = attempts.get(intent.requestId);
		      if (!prior2) {
		        if (event.kind === "contract/run-checkpoint") return null;
		        attempts.set(intent.requestId, intent);
		        continue;
		      }
		      if (prior2.identity !== intent.identity || prior2.taskId !== intent.taskId) return null;
		      if (event.kind === "contract/run-checkpoint" && intent.state !== prior2.state) {
		        const allowed = prior2.state === "requested" && (intent.state === "running" || intent.state === "interrupted") || prior2.state === "running" && intent.state === "interrupted";
		        if (!allowed || prior2.run) return null;
		      }
		      if (event.kind === "contract/run-checkpoint") prior2.state = intent.state;
		      prior2.seq = event.seq;
		      prior2.checkpointed || (prior2.checkpointed = intent.checkpointed);
		      continue;
		    }
		    const run = runFromEvent(event, chainId);
		    if (!run) return null;
		    if (run.origin !== "d-gate") continue;
		    const prior = attempts.get(run.requestId);
		    const priorRun = runIds.get(run.id);
		    if (priorRun && !sameValue(priorRun, run)) return null;
		    if (!prior) return null;
		    if (prior.run) {
		      if (prior.run.id !== run.id || !sameValue(prior.run, run)) return null;
		      continue;
		    }
		    const binding = adoption.obligationBindings.find((value) => value.itemId === run.itemId);
		    if (prior.state !== "running" || !binding || !sameRef2(run.planRef, prior.planRef) || !sameRef2(run.policyRef, prior.policyRef) || !sameRef2(run.planRef, adoption.planRef) || !sameRef2(run.policyRef, adoption.policyRef) || run.taskId !== prior.taskId || run.itemId !== prior.itemId || run.origin !== prior.origin || !sameValue(run.obligationIds, binding.obligationIds) || !sameValue(run.argv, prior.argv) || run.cwd !== prior.cwd || !sameValue(run.before, prior.before) || run.startedAt < prior.requestedAt || !sameValue(run.before.repo, run.after.repo) || run.before.worktreeDir !== run.after.worktreeDir || run.before.branch !== run.after.branch) return null;
		    prior.run = run;
		    prior.seq = event.seq;
		    runIds.set(run.id, run);
		  }
		  return [...attempts.values()].sort((left, right) => left.seq - right.seq);
		}
		function assessmentForRun(events, chainId, run) {
		  const matches2 = events.filter((event2) => event2.chainId === chainId && event2.kind === "contract/run-assessed" && isRecord3(event2.payload["assessment"]) && event2.payload["assessment"]["runId"] === run.id);
		  if (matches2.length !== 1) return null;
		  const event = matches2[0];
		  const runRecordedEvents = events.filter((candidate) => candidate.chainId === chainId && candidate.kind === "contract/run-recorded" && isRecord3(candidate.payload["run"]) && candidate.payload["run"]["id"] === run.id);
		  if (runRecordedEvents.length === 0 || runRecordedEvents.some((candidate) => candidate.seq >= event.seq)) return null;
		  const value = event.payload["assessment"];
		  if (!hasExactKeys3(event.payload, ["chainId", "assessment"]) || event.payload["chainId"] !== chainId || event.taskId !== null || event.author !== "system" || !isRecord3(value) || !hasExactKeys3(value, ["id", "runId", "category", "producer", "failureObligationIds", "authorTaskId", "authorSessionId", "caseCount", "observedFiles", "evidenceRefs", "explanation"]) || !nonBlank(value["id"]) || value["runId"] !== run.id || !["satisfied", "true-test-failure", "expected-red", "infrastructure", "zero-tests", "stale", "unknown"].includes(String(value["category"])) || !["system-adapter", "agent-analysis"].includes(String(value["producer"])) || !Array.isArray(value["failureObligationIds"]) || !value["failureObligationIds"].every(nonBlank) || new Set(value["failureObligationIds"]).size !== value["failureObligationIds"].length || !(value["authorTaskId"] === null || nonBlank(value["authorTaskId"])) || value["authorSessionId"] !== run.sessionId || !(value["caseCount"] === null || Number.isSafeInteger(value["caseCount"]) && value["caseCount"] >= 0) || !(value["observedFiles"] === null || Array.isArray(value["observedFiles"]) && value["observedFiles"].every(nonBlank)) || !Array.isArray(value["evidenceRefs"]) || !value["evidenceRefs"].every(evidenceRefOf) || new Set(value["evidenceRefs"].map((ref) => ref.id)).size !== value["evidenceRefs"].length || !nonBlank(value["explanation"])) return null;
		  if (value["producer"] === "system-adapter" && value["authorTaskId"] !== null) return null;
		  return value;
		}
		function runStatusOf(task, events, attempts, failures) {
		  if (task.assignee !== "d" || task.mode !== "execute" || !attempts) return "unknown";
		  const latest = attempts.filter((attempt) => attempt.taskId === task.id).at(-1);
		  if (!latest) return "unknown";
		  if (latest.state === "requested") return latest.checkpointed ? "not-run" : "unknown";
		  if (latest.state === "interrupted") return "run-fault";
		  if (!latest.run) return "unknown";
		  const { run } = latest;
		  const { process: process2 } = run;
		  if (process2.signal !== null || process2.timedOut || process2.aborted || process2.infrastructureError !== null) return "run-fault";
		  const assessment = assessmentForRun(events, run.chainId, run);
		  if (!assessment) return "unknown";
		  if (assessment.category === "infrastructure" && assessment.producer === "system-adapter") return "run-fault";
		  if (assessment.category === "true-test-failure" && failures?.some((entry) => entry.action === "debit" && entry.chainId === run.chainId && entry.runId === run.id && entry.assessmentId === assessment.id && run.obligationIds.includes(entry.obligationId))) return "failure";
		  if (assessment.category === "satisfied" && assessment.producer === "system-adapter" && process2.exitCode === 0 && run.before.inputDigest === run.after.inputDigest) return "satisfied";
		  return "unknown";
		}
		function contractRefKeyOf(ref) {
		  return `${ref.id}@${ref.revision}:${ref.digest}`;
		}
		function clientGreenWindowsOf(events, chainId) {
		  const windows = [];
		  for (const event of events) {
		    if (event.chainId !== chainId || event.kind !== "runtime/quality-extension-granted") continue;
		    if (!hasExactKeys3(event.payload, ["window", "controlRef", "expectedContractRefs"]) || !isRecord3(event.payload["window"])) return null;
		    const window2 = event.payload["window"];
		    if (!isRecord3(window2) || !isRecord3(window2["scope"])) return null;
		    if (window2["scope"]["kind"] !== "green") continue;
		    if (!hasKeys(window2, ["id", "chainId", "scope", "grantRef", "policyRef", "planRef", "limit", "startingSeq", "createdByControlId"]) || window2["chainId"] !== chainId || !nonBlank(window2["id"]) || !nonBlank(window2["policyRef"]) || !nonBlank(window2["planRef"]) || !nonBlank(window2["scope"]["obligationId"]) || !Number.isSafeInteger(window2["limit"]) || window2["limit"] <= 0 || !Number.isFinite(window2["startingSeq"])) return null;
		    windows.push({
		      id: window2["id"],
		      obligationId: window2["scope"]["obligationId"],
		      policyRef: window2["policyRef"],
		      planRef: window2["planRef"],
		      limit: window2["limit"],
		      startingSeq: window2["startingSeq"],
		      seq: event.seq
		    });
		  }
		  return windows;
		}
		function clientCurrentGreenWindow(windows, adoption, obligationId) {
		  if (!windows) return null;
		  const policyRef = contractRefKeyOf(adoption.policyRef);
		  const planRef = contractRefKeyOf(adoption.planRef);
		  const window2 = windows.filter((candidate) => candidate.obligationId === obligationId && candidate.policyRef === policyRef && candidate.planRef === planRef).sort((left, right) => right.startingSeq - left.startingSeq || right.seq - left.seq)[0];
		  return window2 ? { found: true, window: window2 } : { found: false };
		}
		function clientGreenRunWindowRequests(events, chainId) {
		  const bindings = /* @__PURE__ */ new Map();
		  for (const event of events) {
		    if (event.chainId !== chainId || event.kind !== "runtime/quality-run-bound") continue;
		    if (!hasExactKeys3(event.payload, ["runId", "windowIds", "identity"]) || !nonBlank(event.payload["runId"]) || !Array.isArray(event.payload["windowIds"]) || event.payload["windowIds"].length === 0 || !event.payload["windowIds"].every(nonBlank) || new Set(event.payload["windowIds"]).size !== event.payload["windowIds"].length) return null;
		    const windowIds = [...event.payload["windowIds"]];
		    const prior = bindings.get(event.payload["runId"]);
		    if (prior && !sameValue(prior, windowIds)) return null;
		    if (!prior) bindings.set(event.payload["runId"], windowIds);
		  }
		  return bindings;
		}
		function contractEvidenceOf(task, chain, events) {
		  if (chain.executionContractVersion !== 2) return null;
		  const adoption = latestPlanAdoption(events, chain.id);
		  const budget = planGreenBudget(adoption);
		  const attempts = adoption ? runHistoryOf(events, chain.id, adoption) : null;
		  const failures = adoption && attempts ? greenFailureEntries(events, chain.id, adoption, attempts) : null;
		  const greenWindows = budget ? clientGreenWindowsOf(events, chain.id) : null;
		  const activeGreenWindow = budget && adoption ? clientCurrentGreenWindow(greenWindows, adoption, budget.obligationId) : null;
		  let greenFailureCount = null;
		  let greenFailureLimit = null;
		  if (budget && attempts && failures) {
		    if (activeGreenWindow?.found) {
		      const bindings = clientGreenRunWindowRequests(events, chain.id);
		      if (bindings) {
		        const boundRequests = new Set([...bindings.entries()].filter(([, windowIds]) => windowIds.includes(activeGreenWindow.window.id)).map(([requestId]) => requestId));
		        const windowRunIds = new Set(attempts.filter((attempt) => boundRequests.has(attempt.requestId) && attempt.run !== null).map((attempt) => attempt.run.id));
		        greenFailureCount = countGreenWindowTrueFailures(
		          failures,
		          chain.id,
		          budget.obligationId,
		          windowRunIds
		        );
		        greenFailureLimit = activeGreenWindow.window.limit;
		      }
		    } else if (activeGreenWindow?.found === false) {
		      greenFailureCount = countTrueGreenFailures(failures, chain.id, budget.obligationId);
		      greenFailureLimit = budget.limit;
		    }
		  }
		  const reviewEvents = events.filter((event) => event.chainId === chain.id);
		  return {
		    runStatus: runStatusOf(task, events, attempts, failures),
		    greenFailureCount,
		    greenFailureLimit,
		    ptReviewRounds: reviewRoundsOf(reviewEvents, chain.id, "pt"),
		    dtReviewRounds: reviewRoundsOf(reviewEvents, chain.id, "dt"),
		    reviewRoundLimit: MAX_CONTRACT_REVIEW_REWORKS,
		    acceptance: "unknown"
		  };
		}
		function closeoutViewOf(chainId, tasks, events, chainCompleted) {
		  let mergeFailure = null;
		  let syncFailure = null;
		  let status = null;
		  let remoteVerified = false;
		  let currentBinding = null;
		  let currentTaskId = null;
		  const cleanupFailures = /* @__PURE__ */ new Set();
		  const deliveryIds = new Set(tasks.filter((task) => task.assignee === "d").map((task) => task.id));
		  for (const event of [...events].sort((left, right) => left.seq - right.seq)) {
		    if (event.chainId !== chainId || !event.taskId || !deliveryIds.has(event.taskId) || event.author !== "system") continue;
		    if (event.kind === "chain/closeout-stage") {
		      const binding = event.payload["binding"];
		      if (!isRecord3(binding) || !["repoDir", "targetBranch", "featureBranch", "worktreeDir", "deliveryCommit"].every((key) => nonBlank(binding[key]))) continue;
		      const identity = `${event.taskId}:${stableJson(binding)}`;
		      if (currentBinding !== null && currentBinding !== identity) {
		        mergeFailure = null;
		        syncFailure = null;
		        cleanupFailures.clear();
		        remoteVerified = false;
		        status = null;
		      }
		      currentBinding = identity;
		      currentTaskId = event.taskId;
		      switch (event.payload["stage"]) {
		        case "remote-uncertain":
		          status = "\u8FDC\u7AEF\u5408\u5165\u7ED3\u679C\u5F85\u6838\u9A8C";
		          remoteVerified = false;
		          break;
		        case "remote-verified":
		          status = "\u8FDC\u7AEF\u5DF2\u5408\u5165\uFF0C\u672C\u5730\u540C\u6B65\u5F85\u5904\u7406";
		          remoteVerified = true;
		          mergeFailure = null;
		          break;
		        case "workspace-synced":
		          status = "\u8FDC\u7AEF\u5DF2\u5408\u5165\uFF0C\u672C\u5730\u5DF2\u540C\u6B65\uFF0C\u6E05\u7406\u5F85\u5904\u7406";
		          syncFailure = null;
		          break;
		        case "cleanup-completed":
		          status = "\u8FDC\u7AEF\u5DF2\u5408\u5165\uFF0C\u672C\u5730\u5DF2\u540C\u6B65\uFF0C\u4E34\u65F6\u8D44\u6E90\u5DF2\u6E05\u7406";
		          cleanupFailures.clear();
		          break;
		      }
		      continue;
		    }
		    if (event.kind !== "task/commented") continue;
		    if (currentTaskId !== null && event.taskId !== currentTaskId) continue;
		    const body = event.payload["body"];
		    if (typeof body !== "string") continue;
		    if (body.startsWith("[merge-failed]")) mergeFailure = `${remoteVerified ? "\u6536\u5C3E\u5F02\u5E38" : "\u5408\u5165\u672A\u786E\u8BA4"}\uFF1A${body.slice("[merge-failed]".length).trim()}`;
		    else if (body.startsWith("[merge-done]")) mergeFailure = null;
		    else if (body.startsWith("[ff-conflict]")) syncFailure = `\u672C\u5730\u540C\u6B65\u5F02\u5E38\uFF1A${body.slice("[ff-conflict]".length).trim()}`;
		    else if (body.startsWith("[merge-cleanup-failed]")) cleanupFailures.add(body.slice("[merge-cleanup-failed]".length).trim());
		  }
		  const notices = chainCompleted ? [...cleanupFailures].map((detail) => `\u4E34\u65F6\u8D44\u6E90\u5DF2\u4FDD\u7559\uFF08\u4E0D\u5F71\u54CD\u5B8C\u6210\uFF09\uFF1A${detail}`) : [];
		  const warnings = [
		    mergeFailure,
		    syncFailure,
		    ...chainCompleted ? [] : [...cleanupFailures].map((detail) => `\u6E05\u7406\u5F02\u5E38\uFF1A${detail}`)
		  ].filter((value) => value !== null);
		  if (notices.length > 0 && status === "\u8FDC\u7AEF\u5DF2\u5408\u5165\uFF0C\u672C\u5730\u5DF2\u540C\u6B65\uFF0C\u6E05\u7406\u5F85\u5904\u7406") {
		    status = "\u8FDC\u7AEF\u5DF2\u5408\u5165\uFF0C\u672C\u5730\u5DF2\u540C\u6B65\uFF0C\u4E34\u65F6\u8D44\u6E90\u5DF2\u4FDD\u7559";
		  }
		  return { warnings, notices, status };
		}
		function acceptanceViewOf(chainId, state) {
		  const index = state.acceptances;
		  const candidate = index?.candidates.get(chainId);
		  if (!candidate) return null;
		  const savedDraft = index?.drafts.get(chainId);
		  const draft = savedDraft?.chainId === candidate.chainId && savedDraft.round === candidate.round && savedDraft.candidateDigest === candidate.candidateDigest ? savedDraft : void 0;
		  const savedAcceptance = index?.acceptances.get(chainId);
		  const accepted = savedAcceptance && acceptanceAppliesTo(savedAcceptance, candidate) ? savedAcceptance : void 0;
		  const resultsByRef = /* @__PURE__ */ new Map();
		  for (const result of draft?.results ?? []) resultsByRef.set(result.ref, { status: result.status });
		  for (const result of accepted?.results ?? []) resultsByRef.set(result.ref, { status: result.status });
		  const batches = (index?.batches.get(chainId) ?? []).map((batch) => ({
		    batchId: batch.batchId,
		    round: batch.round,
		    issues: batch.issues.map((issue) => ({ ref: issue.ref, detail: issue.detail }))
		  }));
		  return {
		    round: candidate.round,
		    candidateDigest: candidate.candidateDigest,
		    finalDTaskId: candidate.finalDTaskId,
		    dtReviewTaskId: candidate.dtReviewTaskId,
		    draft: { notes: [...draft?.notes ?? []], issues: [...draft?.issues ?? []] },
		    scenarios: candidate.scenarios.map((scenario) => ({
		      ref: scenario.ref,
		      expected: scenario.expected,
		      operation: scenario.operation,
		      mandatory: scenario.mandatory,
		      status: resultsByRef.get(scenario.ref)?.status ?? "pending"
		    })),
		    batches,
		    accepted: accepted ? { round: accepted.round, candidateDigest: accepted.candidateDigest, acceptedAt: accepted.acceptedAt } : null
		  };
		}
		function chainAcceptanceOf(chainId, state) {
		  return acceptanceViewOf(chainId, state);
		}
		function chainAuditOf(chainId, state) {
		  const auditRec = state.auditWarnings.get(chainId);
		  return auditRec ? {
		    warned: true,
		    confirmed: auditRec.confirmedAt !== null,
		    resolved: auditRec.resolvedAt !== null,
		    evidenceCount: auditRec.evidence.length,
		    evidence: auditRec.evidence
		  } : null;
		}
		var STATUS_LABEL = {
		  triage: "\u5206\u8BCA",
		  todo: "\u5F85\u529E",
		  ready: "\u5C31\u7EEA",
		  running: "\u6267\u884C\u4E2D",
		  interrupted: "\u6267\u884C\u4E2D\u65AD",
		  blocked: "\u53D7\u963B",
		  done: "\u5B8C\u6210",
		  failed: "\u5931\u8D25",
		  archived: "\u5DF2\u5F52\u6863"
		};
		function statusLabelOf(status) {
		  return STATUS_LABEL[status];
		}
		function phaseOf(task, ordered) {
		  if (task.assignee === "p") return "P";
		  if (task.assignee === "d") return "D";
		  if (task.assignee === "w" && task.mode === "kb") {
		    const dIndex = ordered.findIndex((value) => value.assignee === "d");
		    return dIndex >= 0 && ordered.indexOf(task) > dIndex ? "W3" : "W2";
		  }
		  return task.assignee.toUpperCase();
		}
		function lineStateOf(task, selectedTaskId) {
		  if (task.status === "blocked" || task.status === "failed") return "blocked";
		  if (task.id === selectedTaskId || task.status === "running") return "active";
		  if (task.status === "done" || task.status === "archived") return "complete";
		  return "pending";
		}
		function taskOrder(tasks, state) {
		  const seq = /* @__PURE__ */ new Map();
		  for (const ev of state.events) {
		    if (ev.kind === "task/created" && ev.taskId) seq.set(ev.taskId, ev.seq);
		  }
		  return [...tasks].sort((a, b) => {
		    const aSeq = seq.get(a.id) ?? Number.MAX_SAFE_INTEGER;
		    const bSeq = seq.get(b.id) ?? Number.MAX_SAFE_INTEGER;
		    return aSeq - bSeq || a.id.localeCompare(b.id);
		  });
		}
		function activityLabel(task, state, now) {
		  let lastAt = 0;
		  for (const h of task.heartbeats) lastAt = Math.max(lastAt, h);
		  for (const ev of state.events) {
		    if (ev.taskId === task.id) lastAt = Math.max(lastAt, ev.at);
		  }
		  if (!lastAt) return "\u5F85\u542F\u52A8";
		  const diff = Math.max(0, now - lastAt);
		  if (diff < 6e4) return "\u521A\u521A";
		  if (diff < 36e5) return `${Math.floor(diff / 6e4)}m`;
		  if (diff < 864e5) return `${Math.floor(diff / 36e5)}h`;
		  return `${Math.floor(diff / 864e5)}d`;
		}
		function blockedSummary(chainId, state) {
		  if (state.chains.get(chainId)?.status === "blocked") {
		    const ev2 = [...state.events].reverse().find((e) => e.chainId === chainId && e.kind === "chain/blocked");
		    return String(ev2?.payload["reason"] ?? "") || "\u94FE\u7EA7\u963B\u585E\uFF08\u539F\u56E0\u672A\u8BB0\u5F55\uFF09";
		  }
		  const blockedIds = new Set(
		    [...state.tasks.values()].filter((t) => t.chainId === chainId && (t.status === "blocked" || t.status === "failed")).map((t) => t.id)
		  );
		  if (blockedIds.size === 0) return null;
		  const ev = [...state.events].reverse().find((e) => e.chainId === chainId && e.taskId !== null && blockedIds.has(e.taskId) && (e.kind === "task/blocked" || e.kind === "task/failed"));
		  return ev ? String(ev.payload["reason"] ?? "") : null;
		}
		function blockInfoOf(task, events) {
		  if (task.status !== "blocked") return null;
		  const taskEvents = events.filter((event) => event.taskId === task.id);
		  const blocks = taskEvents.filter((event) => event.kind === "task/blocked");
		  const unblocks = taskEvents.filter((event) => event.kind === "task/unblocked");
		  const latestBlock = blocks.at(-1) ?? null;
		  const latestUnblock = unblocks.at(-1) ?? null;
		  const completedAfterBlock = latestBlock && taskEvents.some((event) => event.seq > latestBlock.seq && event.kind === "task/completed");
		  const dispositions = /* @__PURE__ */ new Set(["continue", "external-fixed", "redirect", "abandon"]);
		  const rawDisposition = latestUnblock?.payload["disposition"];
		  const categories = /* @__PURE__ */ new Set(["correctable-exhausted", "environment", "role-reported", "guard-exhausted", "plan-revision-required", "unknown"]);
		  const owners = /* @__PURE__ */ new Set(["agent", "human-env", "human-decision", "upstream", "unknown"]);
		  const rawCategory = latestBlock?.payload["category"];
		  const rawOwner = latestBlock?.payload["owner"];
		  const failedChecks = latestBlock?.payload["diagnosis"];
		  return {
		    category: typeof rawCategory === "string" && categories.has(rawCategory) ? rawCategory : "unknown",
		    owner: typeof rawOwner === "string" && owners.has(rawOwner) ? rawOwner : "unknown",
		    blockCount: blocks.length,
		    unblockCount: unblocks.length,
		    lastDisposition: typeof rawDisposition === "string" && dispositions.has(rawDisposition) ? rawDisposition : null,
		    // Currently blocked after an earlier release is the persisted, observable outcome.
		    lastResult: latestUnblock ? completedAfterBlock ? "completed" : "reblocked" : "pending",
		    failedChecks: isRecord3(failedChecks) && Array.isArray(failedChecks["failedChecks"]) ? failedChecks["failedChecks"].map(String) : []
		  };
		}
		function compactInterruptionReason(reason) {
		  const value = reason.replace(/\s+/g, " ").trim();
		  if (/closeout-missing|returned idle without a task completion/i.test(value)) return "\u4F1A\u8BDD\u4E2D\u65AD\uFF0C\u672A\u63D0\u4EA4\u5B8C\u6210\u7ED3\u679C";
		  if (/green-verification-required|runtime-unavailable|verification.*required/i.test(value)) return "\u8FD0\u884C\u4E2D\u65AD\uFF0C\u5C1A\u672A\u53D6\u5F97\u5B8C\u6574\u9A8C\u8BC1\u8BC1\u636E";
		  if (!value) return "\u8FD0\u884C\u4F1A\u8BDD\u5DF2\u4E2D\u65AD";
		  return value.length > 96 ? `${value.slice(0, 93)}\u2026` : value;
		}
		var HUMAN_DECISION_REASON = /(?:stall-watchdog|create-failed|config-error|plan-revision|method-revision|gave_up|gate bounced|green-limit|rework-limit|(?:retry|rework|failure|tool|attempt|guard|budget|infra-retry)[-_ ]?(?:exhausted|limit)|(?:重试|返工|失败|工具|预算|护栏)(?:已)?耗尽|(?:达到|超过)(?:重试|返工|预算|护栏)?上限|exhaust(?:ed|ion)|耗尽|approval|authorization|budget|预算|审批|豁免|waiv(?:e|ed|er)|requires?\s+(?:approval|authorization))/i;
		var AUTH_DECISION_REASON = /(permission[-_ ]?denied|unauthori[sz]ed|未授权)/i;
		var AUTH_RECOVERY_REASON = /(?:unauthori[sz]ed|permission[-_ ]?denied|未授权).{0,80}(?:retry|retri|recover|恢复|重试)/i;
		var SYSTEM_RECOVERABLE_REASON = /((?:^|[^a-z])lock(?:[^a-z]|$)|model-unavailable|stale[-_ ]?session|session[-_ ]|snapshot|transient\s+io|temporary\s+io|临时\s*io|kb[-_ ]?(unreachable|insufficient|linkage)|plugin|field|schema|runtime-adoption-required|stale-reclaim|互链|快照|锁|会话失效|插件异常|字段错误)/i;
		var SYSTEM_RECOVERY_SIGNAL = /(?:system\s+retry|retry\s+scheduled|auto[-_ ]?recover|自动重试|系统重试|系统恢复|scheduled\s+retry|recovering\s+automatically)/i;
		var HUMAN_OWNERS = /* @__PURE__ */ new Set(["human-decision"]);
		var SYSTEM_OWNERS = /* @__PURE__ */ new Set(["agent", "human-env", "upstream"]);
		var HUMAN_CATEGORIES = /* @__PURE__ */ new Set(["real-quality-failure", "plan-revision-required", "guard-exhausted", "permission-denied"]);
		var SYSTEM_CATEGORIES = /* @__PURE__ */ new Set([
		  "environment",
		  "correctable-exhausted",
		  "role-reported",
		  "environment-unavailable",
		  "runtime-assembly",
		  "session-protocol",
		  "correctable-input",
		  "contract-evidence-missing"
		]);
		function recoveryAttentionOfReason(reason) {
		  const value = reason.trim();
		  if (!value) return "unknown";
		  if (HUMAN_DECISION_REASON.test(value)) return "human-decision";
		  if (SYSTEM_RECOVERY_SIGNAL.test(value)) return "system";
		  if (AUTH_RECOVERY_REASON.test(value)) return "system";
		  if (AUTH_DECISION_REASON.test(value)) return "human-decision";
		  if (SYSTEM_RECOVERABLE_REASON.test(value)) return "system";
		  return "unknown";
		}
		function structuredAttention(category, owner) {
		  if (category === "permission-denied") return "human-decision";
		  if (category && HUMAN_CATEGORIES.has(category)) return "human-decision";
		  if (owner && HUMAN_OWNERS.has(owner)) return "human-decision";
		  if (category && SYSTEM_CATEGORIES.has(category)) return "system";
		  if (owner && SYSTEM_OWNERS.has(owner)) return "system";
		  return "unknown";
		}
		function reasonAttention(reason) {
		  return recoveryAttentionOfReason(reason);
		}
		function combinedAttention(reason, category, owner) {
		  const structured = structuredAttention(category, owner);
		  if (structured === "human-decision") return "human-decision";
		  const byReason = reasonAttention(reason);
		  if (byReason === "human-decision") return "human-decision";
		  if (byReason === "system") return "system";
		  if (structured === "system") return "system";
		  return "unknown";
		}
		function interruptedAttentionOf(task, events, runtime) {
		  if (task.status !== "interrupted") return null;
		  const stop = runtime?.stop ?? (() => {
		    const latest = [...events].reverse().find((event) => event.taskId === task.id && event.kind === "runtime/interrupted");
		    if (!latest) return null;
		    const payload = latest.payload;
		    return {
		      code: String(payload["code"] ?? "unknown"),
		      category: String(payload["category"] ?? "unknown"),
		      confidence: String(payload["confidence"] ?? "unknown"),
		      detail: String(payload["detail"] ?? ""),
		      evidenceRefs: Array.isArray(payload["evidenceRefs"]) ? payload["evidenceRefs"].map(String) : []
		    };
		  })();
		  if (!stop) return null;
		  const reason = stop.detail;
		  if (stop.code === "user-cancelled") return { kind: "paused", reason, waitingFor: null };
		  if (stop.code === "green-limit" || stop.code === "rework-limit") {
		    return { kind: "human-decision", reason, waitingFor: "human" };
		  }
		  if (stop.code === "configuration-invalid") {
		    return { kind: "system", reason, waitingFor: "system" };
		  }
		  const attention = combinedAttention(reason, stop.category, null);
		  if (attention === "human-decision") {
		    return { kind: "human-decision", reason, waitingFor: "human" };
		  }
		  return {
		    kind: "system",
		    reason,
		    waitingFor: runtime?.waitingFor ? "upstream" : "system"
		  };
		}
		function phaseGateAttentionOf(task, runtime) {
		  if (task.status !== "done" || !runtime?.v2 || runtime.stop?.code !== "rework-limit") return null;
		  const action = runtime.actions.find((candidate) => candidate.kind === "continue");
		  if (!action || action.kind !== "continue" || action.target.kind !== "orchestration") return null;
		  const phase = task.assignee === "pt" && task.mode === "review-plan" ? "pt" : task.assignee === "dt" && task.mode === "review-impl" ? "dt" : null;
		  if (!phase || action.target.phase !== phase) return null;
		  return { kind: "human-decision", reason: runtime.stop.detail, waitingFor: "human" };
		}
		function blockedAttentionOf(task, events) {
		  if (task.status !== "blocked") return null;
		  const latest = [...events].reverse().find((event) => event.taskId === task.id && event.kind === "task/blocked");
		  if (!latest) return null;
		  const payload = latest.payload;
		  const fact = isRecord3(payload["failureFact"]) ? payload["failureFact"] : null;
		  const category = typeof payload["category"] === "string" ? payload["category"] : typeof fact?.["category"] === "string" ? fact["category"] : null;
		  const owner = typeof payload["owner"] === "string" ? payload["owner"] : typeof fact?.["owner"] === "string" ? fact["owner"] : null;
		  const reason = typeof payload["reason"] === "string" ? payload["reason"] : "";
		  const attention = combinedAttention(reason, category, owner);
		  if (attention === "human-decision") {
		    return { kind: "human-decision", reason, waitingFor: "human" };
		  }
		  if (attention === "system") {
		    return { kind: "system", reason, waitingFor: "system" };
		  }
		  if (!category && !owner) return null;
		  return { kind: "unknown", reason, waitingFor: null };
		}
		function failedAttentionOf(task, events) {
		  if (task.status !== "failed") return null;
		  const latest = [...events].reverse().find((event) => event.taskId === task.id && event.kind === "task/failed");
		  if (!latest) return null;
		  const payload = latest.payload;
		  const fact = isRecord3(payload["failureFact"]) ? payload["failureFact"] : null;
		  const category = typeof payload["category"] === "string" ? payload["category"] : typeof fact?.["category"] === "string" ? fact["category"] : null;
		  const owner = typeof payload["owner"] === "string" ? payload["owner"] : typeof fact?.["owner"] === "string" ? fact["owner"] : null;
		  const reason = typeof payload["reason"] === "string" ? payload["reason"] : "";
		  const attention = combinedAttention(reason, category, owner);
		  if (attention === "human-decision") {
		    return { kind: "human-decision", reason, waitingFor: "human" };
		  }
		  if (payload["infra"] === true || attention === "system") {
		    return { kind: "system", reason, waitingFor: "system" };
		  }
		  return { kind: "unknown", reason, waitingFor: null };
		}
		var ATTENTION_PRIORITY = {
		  "human-decision": 3,
		  system: 2,
		  paused: 1,
		  unknown: 0
		};
		function chainTaskAttentionKind(tasks, events, runtimeOf, attentionById) {
		  let strongest = "unknown";
		  let hasInterrupted = false;
		  for (const task of tasks) {
		    if (task.status === "interrupted") hasInterrupted = true;
		    const runtime = runtimeOf?.(task) ?? null;
		    const phaseGate = task.status === "done" && runtime?.stop?.code === "rework-limit" && runtime.actions.some((action) => action.kind === "continue" && action.target.kind === "orchestration");
		    if (task.status !== "blocked" && task.status !== "failed" && task.status !== "interrupted" && !phaseGate) continue;
		    const kind = (attentionById?.get(task.id) ?? taskAttentionOf(task, events, runtime)).kind;
		    if (ATTENTION_PRIORITY[kind] > ATTENTION_PRIORITY[strongest]) strongest = kind;
		  }
		  if (strongest === "unknown" && hasInterrupted) return "paused";
		  return strongest;
		}
		function taskAttentionOf(task, events, runtime = null) {
		  return interruptedAttentionOf(task, events, runtime) ?? phaseGateAttentionOf(task, runtime) ?? blockedAttentionOf(task, events) ?? failedAttentionOf(task, events) ?? { kind: "unknown", reason: "", waitingFor: null };
		}
		function chainAttentionOf(chain, events) {
		  if (chain.status !== "blocked") return { kind: "unknown", reason: "" };
		  const latest = [...events].reverse().find((event) => event.chainId === chain.id && event.kind === "chain/blocked");
		  const reason = typeof latest?.payload["reason"] === "string" ? latest.payload["reason"] : "";
		  return { kind: combinedAttention(reason, null, null), reason };
		}
		function chainProgressLabel(chain, events, tasks = [], runtimeOf, attentionById) {
		  if (chain.status === "completed") return "\u6574\u94FE\u5B8C\u6210";
		  if (chain.status === "awaiting-human-acceptance") return "\u5F85\u4EBA\u5DE5\u9A8C\u6536";
		  if (chain.status === "awaiting-merge-confirm") return "\u7CFB\u7EDF\u6536\u5C3E\u4E2D";
		  if (chain.status === "aborted") return "\u5DF2\u4E2D\u6B62";
		  if (chain.status === "blocked") {
		    const attention2 = chainAttentionOf(chain, events);
		    if (attention2.kind === "system") return "\u7CFB\u7EDF\u5904\u7406\u4E2D";
		    if (attention2.kind === "human-decision") return "\u5F85\u4F60\u51B3\u5B9A";
		    return "\u94FE\u8DEF\u53D7\u963B";
		  }
		  if (chain.status === "planning") {
		    const cardEvent = [...events].reverse().find((event) => event.chainId === chain.id && (event.kind === "spec-card/created" || event.kind === "spec-card/approved"));
		    return cardEvent?.kind === "spec-card/created" ? "\u5F85\u5BA1\u6279" : "\u89C4\u5212\u4E2D";
		  }
		  const attention = chainTaskAttentionKind(tasks, events, runtimeOf, attentionById);
		  if (attention === "human-decision") return "\u5F85\u4F60\u51B3\u5B9A";
		  if (attention === "system") return "\u7CFB\u7EDF\u5904\u7406\u4E2D";
		  if (attention === "paused") return "\u5DF2\u6682\u505C";
		  return "\u8FDB\u884C\u4E2D";
		}
		function chainAttentionKind(chain, tasks, events, runtimeOf, attentionById) {
		  if (chain.status === "blocked") return chainAttentionOf(chain, events).kind;
		  if (chain.status === "awaiting-human-acceptance") return "human-decision";
		  if (chain.status === "awaiting-merge-confirm") return "system";
		  if (chain.status === "completed" || chain.status === "aborted") return "unknown";
		  const attention = chainTaskAttentionKind(tasks, events, runtimeOf, attentionById);
		  if (attention !== "unknown") return attention;
		  if (chain.status === "planning") {
		    const cardEvent = [...events].reverse().find((event) => event.chainId === chain.id && (event.kind === "spec-card/created" || event.kind === "spec-card/approved"));
		    if (cardEvent?.kind === "spec-card/created") return "human-decision";
		  }
		  return "unknown";
		}
		function taskProgressLabel(task, events, runtime = null) {
		  if (task.status === "done") return "\u5361\u7247\u5DF2\u5B8C\u6210";
		  if (task.status === "archived") return "\u5DF2\u5F52\u6863";
		  if (task.status === "interrupted" || task.status === "blocked" || task.status === "failed") {
		    const attention = taskAttentionOf(task, events, runtime);
		    if (task.status === "interrupted" && attention.kind === "system" && runtime?.v2) return "\u4E2D\u65AD";
		    if (task.status === "blocked" && attention.kind === "system" && runtime?.v2) return "\u5DF2\u963B\u585E";
		    return progressLabelOfAttention(attention.kind, statusLabelOf(task.status));
		  }
		  return statusLabelOf(task.status);
		}
		function progressLabelOfAttention(kind, fallback) {
		  if (kind === "system") return "\u7CFB\u7EDF\u5904\u7406\u4E2D";
		  if (kind === "paused") return "\u5DF2\u6682\u505C";
		  if (kind === "human-decision") return "\u5F85\u4F60\u51B3\u5B9A";
		  return fallback;
		}
		var SPEC_APPROVAL_OPTION = "\u5728\u89C4\u683C\u8BE6\u60C5\u6838\u5BF9\u540E\u6279\u51C6\u6216\u9000\u56DE\u4FEE\u8BA2";
		var ACCEPTANCE_OPTIONS = ["\u9010\u9879\u8BB0\u5F55\u5FC5\u9A8C\u7ED3\u679C\u5E76\u63A5\u53D7", "\u63D0\u4EA4\u95EE\u9898\u6279\u6B21\u8FDB\u5165\u8FD4\u5DE5", "\u4FDD\u5B58\u8BA8\u8BBA\u8349\u7A3F\uFF08\u4E0D\u63A8\u8FDB\uFF09"];
		var AUDIT_OPTION = "\u786E\u8BA4\u4EA7\u7269\u5F52\u5C5E\uFF0C\u89E3\u9664\u6700\u7EC8\u6C47\u62A5\u963B\u585E";
		var BUDGET_OPTION = "\u5728\u4EFB\u52A1\u5361\u6279\u51C6\u8FFD\u52A0\u6709\u9650\u9A8C\u8BC1\u9884\u7B97\uFF0C\u6216\u6536\u7A84\u8303\u56F4/\u505C\u6B62";
		var REWORK_OPTION = "\u5728\u4EFB\u52A1\u5361\u6279\u51C6\u65B0\u589E\u8FD4\u5DE5\u7A97\u53E3\uFF0C\u6216\u505C\u6B62\u8FD4\u5DE5";
		var REVISION_FOLLOWUP_OPTION = "\u7B49\u5F85 D \u901A\u8FC7\u53D7\u63A7\u4FEE\u8BA2\u8DEF\u5F84\u63D0\u4EA4\u65B9\u6CD5\u4FEE\u8BA2\u7ED3\u679C";
		var D_REVISION_APPROVAL_OPTION = "\u5728\u62E5\u6709\u8005\u4E3B\u4F1A\u8BDD\u8C03\u7528 kanban_approve_tdd_revision \u5E76\u901A\u8FC7 Ask Me \u6279\u51C6\u6216\u62D2\u7EDD";
		var AUTHORIZATION_OPTION = "\u6388\u4E88\u6216\u62D2\u7EDD\u6240\u9700\u6743\u9650";
		var QUALITY_OPTION = "\u51B3\u5B9A\u63A5\u53D7\u73B0\u72B6\u3001\u8C03\u6574\u8303\u56F4\u6216\u505C\u6B62\u4EA4\u4ED8";
		var EXHAUSTED_OPTION = "\u51B3\u5B9A\u662F\u5426\u8FFD\u52A0\u6062\u590D\u7A97\u53E3\u3001\u8C03\u6574\u8303\u56F4\u6216\u505C\u6B62";
		var PAUSED_OPTION = "\u6309\u9700\u6062\u590D\u6267\u884C\u6216\u4FDD\u6301\u6682\u505C";
		function decisionCategoryOf(reason, taskStatus, runtime, chainStatus, categoryHint, failureCode) {
		  if (chainStatus === "awaiting-human-acceptance") return "human-acceptance";
		  if (failureCode === "revision-approval-required") return "d-revision-approval";
		  const qualityContinuation = runtime?.actions.find((action) => action.kind === "continue" && (runtime.stop?.code === "green-limit" || runtime.stop?.code === "rework-limit"));
		  if (runtime?.stop?.code === "green-limit") {
		    return qualityContinuation?.kind === "continue" && qualityContinuation.grantsWindow === false ? "superseded-gate" : "budget";
		  }
		  if (runtime?.stop?.code === "rework-limit") {
		    return qualityContinuation?.kind === "continue" && qualityContinuation.grantsWindow === false ? "superseded-gate" : "rework-limit";
		  }
		  if (taskStatus === "interrupted" && runtime?.stop?.code === "user-cancelled") return "paused";
		  if (/green-limit|budget|预算/i.test(reason)) return "budget";
		  if (/rework-limit|返工.*(?:上限|耗尽|超限)/i.test(reason)) return "rework-limit";
		  if (categoryHint === "permission-denied") return "authorization";
		  if (categoryHint === "plan-revision-required") return "plan-revision";
		  if (categoryHint === "guard-exhausted") return "exhausted";
		  if (/plan-revision-required|method-revision-required|plan-revision|method-revision|计划.*修订|方法.*修订/i.test(reason)) {
		    return "plan-revision";
		  }
		  if (/permission[-_ ]?denied|unauthori[sz]ed|authorization|未授权|需要授权/i.test(reason)) return "authorization";
		  if (categoryHint === "real-quality-failure") return "quality-failure";
		  if (/real-quality-failure|真实失败|质量/i.test(reason)) return "quality-failure";
		  if (/stall-watchdog|create-failed|config-error|gave_up|exhausted|耗尽|上限|超限/i.test(reason)) return "exhausted";
		  return "unknown";
		}
		function decisionCategoryLabel(category) {
		  switch (category) {
		    case "spec-approval":
		      return "\u5F85\u5BA1\u6279";
		    case "human-acceptance":
		      return "\u5F85\u4EBA\u5DE5\u9A8C\u6536";
		    case "audit-confirmation":
		      return "\u5F85\u786E\u8BA4\u4EA7\u7269\u5F52\u5C5E";
		    case "budget":
		      return "\u9884\u7B97\u5DF2\u8017\u5C3D";
		    case "rework-limit":
		      return "\u8FD4\u5DE5\u5DF2\u8FBE\u4E0A\u9650";
		    case "superseded-gate":
		      return "\u65E7\u8D28\u91CF\u95E8\u7981\u5DF2\u88AB\u53D6\u4EE3";
		    case "plan-revision":
		      return "\u9700\u4FEE\u8BA2\u5DF2\u6279\u51C6\u8BA1\u5212";
		    case "d-revision-approval":
		      return "\u5F85\u6279\u51C6\u65B9\u6CD5\u4FEE\u8BA2";
		    case "authorization":
		      return "\u9700\u8981\u6388\u6743";
		    case "quality-failure":
		      return "\u4EA4\u4ED8\u8D28\u91CF\u9700\u88C1\u51B3";
		    case "exhausted":
		      return "\u81EA\u52A8\u6062\u590D\u5DF2\u8017\u5C3D";
		    case "paused":
		      return "\u5DF2\u6682\u505C";
		    case "unknown":
		      return "\u9700\u8981\u4F60\u51B3\u5B9A";
		  }
		}
		function decisionSuggestionOf(category) {
		  switch (category) {
		    case "spec-approval":
		      return "\u6838\u5BF9\u89C4\u683C\u5185\u5BB9\u4E0E\u98CE\u9669\u540E\uFF0C\u518D\u51B3\u5B9A\u6279\u51C6\u6216\u9000\u56DE\u4FEE\u8BA2\u3002";
		    case "human-acceptance":
		      return "\u9010\u9879\u6838\u5BF9\u5FC5\u9A8C\u573A\u666F\u540E\uFF0C\u518D\u51B3\u5B9A\u63A5\u53D7\u6216\u63D0\u4EA4\u95EE\u9898\u6279\u6B21\u3002";
		    case "audit-confirmation":
		      return "\u6838\u5BF9\u8BC1\u636E\u4E2D\u7684\u8DEF\u5F84\u4E0E\u6765\u6E90\u540E\uFF0C\u518D\u786E\u8BA4\u4EA7\u7269\u5F52\u5C5E\u3002";
		    case "budget":
		      return "\u5148\u786E\u8BA4\u5931\u8D25\u662F\u5426\u5C5E\u4E8E\u540C\u4E00\u9A8C\u8BC1\u9879\uFF0C\u518D\u51B3\u5B9A\u662F\u5426\u8FFD\u52A0\u6709\u9650\u7684\u9A8C\u8BC1\u9884\u7B97\u3002";
		    case "rework-limit":
		      return "\u5148\u6838\u5BF9\u672A\u5173\u95ED\u7684\u8BC4\u5BA1\u95EE\u9898\uFF0C\u518D\u51B3\u5B9A\u662F\u5426\u8FFD\u52A0\u8FD4\u5DE5\u7A97\u53E3\u3002";
		    case "superseded-gate":
		      return "\u5408\u540C\u4FEE\u8BA2\u5DF2\u53D6\u4EE3\u65E7\u8D28\u91CF\u7A97\u53E3\uFF1B\u7EE7\u7EED\u53EA\u4F1A\u6E05\u7406\u65E7\u95E8\u7981\uFF0C\u4E0D\u4F1A\u8FFD\u52A0\u65B0\u7A97\u53E3\u3002";
		    case "plan-revision":
		      return "\u5148\u6838\u5BF9\u4FEE\u8BA2\u5BF9\u8303\u56F4\u3001\u98CE\u9669\u548C\u9884\u7B97\u7684\u5F71\u54CD\uFF0C\u518D\u6279\u51C6\u6216\u62D2\u7EDD\u3002";
		    case "d-revision-approval":
		      return "\u5148\u6838\u5BF9\u5019\u9009\u5BF9\u6279\u51C6\u65B9\u6CD5\u3001\u8303\u56F4\u3001\u98CE\u9669\u548C\u9884\u7B97\u7684\u5F71\u54CD\uFF0C\u518D\u5728\u62E5\u6709\u8005\u4E3B\u4F1A\u8BDD\u901A\u8FC7 Ask Me \u6279\u51C6\u6216\u62D2\u7EDD\u3002";
		    case "authorization":
		      return "\u53EA\u5BF9\u660E\u786E\u7684\u6743\u9650\u548C\u7528\u9014\u6388\u4E88\u8BBF\u95EE\uFF0C\u4E0D\u6269\u5927\u6388\u6743\u8303\u56F4\u3002";
		    case "quality-failure":
		      return "\u5148\u6838\u5BF9\u5931\u8D25\u8BC1\u636E\u4E0E\u5F71\u54CD\u8303\u56F4\uFF0C\u518D\u51B3\u5B9A\u63A5\u53D7\u3001\u8C03\u6574\u8303\u56F4\u6216\u505C\u6B62\u3002";
		    case "exhausted":
		      return "\u5148\u6838\u5BF9\u5DF2\u5C1D\u8BD5\u7684\u6062\u590D\u4E0E\u5F53\u524D\u7F3A\u53E3\uFF0C\u518D\u51B3\u5B9A\u4E0B\u4E00\u6B65\u3002";
		    case "paused":
		      return "\u786E\u8BA4\u662F\u5426\u4ECD\u9700\u7EE7\u7EED\u8BE5\u4EFB\u52A1\u3002";
		    case "unknown":
		      return null;
		  }
		}
		function decisionConsequenceOf(category) {
		  switch (category) {
		    case "spec-approval":
		      return "\u4E0D\u51B3\u5B9A\u65F6\uFF0C\u94FE\u8DEF\u505C\u7559\u5728\u89C4\u5212\u9636\u6BB5\uFF0C\u4E0D\u4F1A\u521B\u5EFA\u6267\u884C\u5361\u3002";
		    case "human-acceptance":
		      return "\u4E0D\u51B3\u5B9A\u65F6\uFF0C\u94FE\u8DEF\u505C\u7559\u5728\u4EBA\u5DE5\u9A8C\u6536\uFF0CW3 \u4E0D\u4F1A\u521B\u5EFA\u3002";
		    case "audit-confirmation":
		      return "\u4E0D\u786E\u8BA4\u65F6\uFF0C\u6700\u7EC8\u6C47\u62A5\u4FDD\u6301\u963B\u585E\u3002";
		    case "budget":
		      return "\u4E0D\u51B3\u5B9A\u65F6\uFF0C\u5F53\u524D\u5361\u4FDD\u6301\u4E2D\u65AD\uFF0C\u4E0D\u4F1A\u7EE7\u7EED\u6267\u884C\u9A8C\u8BC1\u3002";
		    case "rework-limit":
		      return "\u4E0D\u51B3\u5B9A\u65F6\uFF0C\u5F53\u524D\u8BC4\u5BA1\u9636\u6BB5\u4FDD\u6301\u6682\u505C\uFF0C\u4E0D\u4F1A\u751F\u6210\u4E0B\u4E00\u8F6E\u8FD4\u5DE5\u3002";
		    case "superseded-gate":
		      return "\u4E0D\u51B3\u5B9A\u65F6\uFF0C\u65E7\u95E8\u7981\u4FDD\u6301\u539F\u72B6\uFF0C\u4E0D\u4F1A\u81EA\u52A8\u7EE7\u7EED\u6216\u6D88\u8017\u65B0\u9884\u7B97\u3002";
		    case "plan-revision":
		      return "\u4E0D\u51B3\u5B9A\u65F6\uFF0C\u5F53\u524D\u4EFB\u52A1\u4FDD\u6301\u963B\u585E\uFF0C\u4E0D\u4F1A\u4F7F\u7528\u672A\u6279\u51C6\u7684\u8BA1\u5212\u6216\u65B9\u6CD5\u3002";
		    case "d-revision-approval":
		      return "\u4E0D\u51B3\u5B9A\u65F6\uFF0CD \u4FDD\u6301\u963B\u585E\uFF0C\u4E0D\u4F1A\u4F7F\u7528\u672A\u6279\u51C6\u7684\u65B9\u6CD5\u6267\u884C\u3002";
		    case "authorization":
		      return "\u4E0D\u6388\u6743\u65F6\uFF0C\u5F53\u524D\u4EFB\u52A1\u4FDD\u6301\u963B\u585E\uFF0C\u4E0D\u4F1A\u6267\u884C\u8D8A\u754C\u64CD\u4F5C\u3002";
		    case "quality-failure":
		      return "\u4E0D\u51B3\u5B9A\u65F6\uFF0C\u5F53\u524D\u4EFB\u52A1\u4FDD\u6301\u963B\u585E\uFF0C\u4E0D\u4F1A\u7EE7\u7EED\u4EA4\u4ED8\u3002";
		    case "exhausted":
		      return "\u4E0D\u51B3\u5B9A\u65F6\uFF0C\u81EA\u52A8\u6062\u590D\u4E0D\u4F1A\u7EE7\u7EED\uFF0C\u4EFB\u52A1\u4FDD\u6301\u5F53\u524D\u72B6\u6001\u3002";
		    case "paused":
		      return "\u4E0D\u64CD\u4F5C\u65F6\uFF0C\u4EFB\u52A1\u4FDD\u6301\u6682\u505C\uFF0C\u4E0D\u4F1A\u81EA\u52A8\u6062\u590D\u3002";
		    case "unknown":
		      return "\u4E0D\u51B3\u5B9A\u65F6\uFF0C\u5F53\u524D\u4EFB\u52A1\u4FDD\u6301\u73B0\u6709\u72B6\u6001\uFF0C\u4E0D\u4F1A\u81EA\u52A8\u63A8\u8FDB\u3002";
		  }
		}
		function decisionOptionsOf(category) {
		  switch (category) {
		    case "spec-approval":
		      return [SPEC_APPROVAL_OPTION];
		    case "human-acceptance":
		      return [...ACCEPTANCE_OPTIONS];
		    case "audit-confirmation":
		      return [AUDIT_OPTION];
		    case "budget":
		      return [BUDGET_OPTION];
		    case "rework-limit":
		      return [REWORK_OPTION];
		    case "superseded-gate":
		      return ["\u6E05\u7406\u5DF2\u53D6\u4EE3\u7684\u65E7\u95E8\u7981\u5E76\u7EE7\u7EED"];
		    case "plan-revision":
		      return [REVISION_FOLLOWUP_OPTION];
		    case "d-revision-approval":
		      return [D_REVISION_APPROVAL_OPTION];
		    case "authorization":
		      return [AUTHORIZATION_OPTION];
		    case "quality-failure":
		      return [QUALITY_OPTION];
		    case "exhausted":
		      return [EXHAUSTED_OPTION];
		    case "paused":
		      return [PAUSED_OPTION];
		    case "unknown":
		      return [];
		  }
		}
		function decisionViewOf(input) {
		  const options = input.options ? [...input.options] : decisionOptionsOf(input.category);
		  return {
		    category: input.category,
		    title: decisionCategoryLabel(input.category),
		    fact: input.fact,
		    options,
		    suggestion: decisionSuggestionOf(input.category),
		    consequence: decisionConsequenceOf(input.category),
		    deadline: null,
		    diagnostic: input.diagnostic?.trim() || null
		  };
		}
		function latestEventOf(events, predicate) {
		  for (let index = events.length - 1; index >= 0; index -= 1) {
		    const event = events[index];
		    if (predicate(event)) return event;
		  }
		  return null;
		}
		function taskFailurePayloadOf(task, events) {
		  const kind = task.status === "blocked" ? "task/blocked" : task.status === "failed" ? "task/failed" : task.status === "interrupted" ? "runtime/interrupted" : null;
		  if (!kind) return { reason: "", category: null, failureFactCode: null, nextAction: null };
		  const event = latestEventOf(events, (value) => value.taskId === task.id && value.kind === kind);
		  if (!event) return { reason: "", category: null, failureFactCode: null, nextAction: null };
		  const payload = event.payload;
		  const fact = isRecord3(payload["failureFact"]) ? payload["failureFact"] : null;
		  return {
		    reason: typeof payload["reason"] === "string" ? payload["reason"] : typeof payload["detail"] === "string" ? payload["detail"] : "",
		    category: typeof payload["category"] === "string" ? payload["category"] : typeof fact?.["category"] === "string" ? fact["category"] : null,
		    failureFactCode: typeof fact?.["code"] === "string" ? fact["code"] : null,
		    nextAction: typeof fact?.["nextAction"] === "string" ? fact["nextAction"] : null
		  };
		}
		function revisionApprovalOption(candidateId) {
		  return candidateId ? `\u5728\u62E5\u6709\u8005\u4E3B\u4F1A\u8BDD\u8C03\u7528 kanban_approve_tdd_revision(${candidateId}) \u5E76\u901A\u8FC7 Ask Me \u6279\u51C6\u6216\u62D2\u7EDD` : D_REVISION_APPROVAL_OPTION;
		}
		function pendingRevisionCandidateId(task, events, failure, revisionCandidates) {
		  for (const candidate of revisionCandidates ?? []) {
		    if (!isRecord3(candidate)) continue;
		    if (typeof candidate["id"] === "string" && candidate["id"].trim()) return candidate["id"].trim();
		    const nested = isRecord3(candidate["candidate"]) ? candidate["candidate"] : null;
		    if (typeof nested?.["id"] === "string" && nested["id"].trim()) return nested["id"].trim();
		  }
		  const comment = latestEventOf(events, (event) => event.taskId === task.id && event.kind === "task/commented" && typeof event.payload["body"] === "string" && String(event.payload["body"]).startsWith("[revision-request] candidateId="));
		  const fromComment = comment ? /^\[revision-request\] candidateId=([^;\s]+)/.exec(String(comment.payload["body"]))?.[1] : void 0;
		  if (fromComment) return fromComment;
		  return failure.nextAction ? /^Review candidate (\S+) in the owning session/i.exec(failure.nextAction)?.[1] ?? null : null;
		}
		function dRevisionDecisionFact(candidateId) {
		  return candidateId ? `D \u5DF2\u63D0\u4EA4\u65B9\u6CD5\u4FEE\u8BA2\u5019\u9009 ${candidateId}\uFF0C\u7B49\u5F85\u62E5\u6709\u8005\u4E3B\u4F1A\u8BDD\u901A\u8FC7 Ask Me \u660E\u786E\u6279\u51C6\uFF1B\u672A\u6279\u51C6\u524D\u4E0D\u4F1A\u4F7F\u7528\u65B0\u65B9\u6CD5\u7EE7\u7EED\u3002` : "D \u5DF2\u63D0\u4EA4\u65B9\u6CD5\u4FEE\u8BA2\u5019\u9009\uFF0C\u7B49\u5F85\u62E5\u6709\u8005\u4E3B\u4F1A\u8BDD\u901A\u8FC7 Ask Me \u660E\u786E\u6279\u51C6\uFF1B\u672A\u6279\u51C6\u524D\u4E0D\u4F1A\u4F7F\u7528\u65B0\u65B9\u6CD5\u7EE7\u7EED\u3002";
		}
		function taskDecisionOf(task, events, attention, runtime, revisionCandidates) {
		  if (attention.kind === "human-decision") {
		    const failure = taskFailurePayloadOf(task, events);
		    const reason = (attention.reason || failure.reason).trim();
		    const category = decisionCategoryOf(reason, task.status, runtime, "executing", failure.category, failure.failureFactCode);
		    const diagnostic = reason || null;
		    let fact = reason || "\u5F53\u524D\u4EFB\u52A1\u9700\u8981\u4F60\u505A\u51FA\u4E1A\u52A1\u51B3\u5B9A\u3002";
		    let options = decisionOptionsOf(category);
		    if (category === "d-revision-approval") {
		      const candidateId = pendingRevisionCandidateId(task, events, failure, revisionCandidates);
		      fact = dRevisionDecisionFact(candidateId);
		      options = [revisionApprovalOption(candidateId)];
		    } else if (category === "budget") {
		      const evidence = runtime?.stop?.evidenceRefs.filter((ref) => ref.startsWith("quality-obligation:")) ?? [];
		      const obligations = evidence.map((ref) => ref.slice("quality-obligation:".length));
		      const label = obligations.length > 0 ? `\uFF1A${obligations.join("\u3001")}` : "";
		      fact = reason.includes("GREEN") || reason.includes("budget") ? reason : `\u540C\u4E00\u9A8C\u8BC1\u9879\u7684\u771F\u5B9E\u5931\u8D25\u5DF2\u8FBE\u5230\u9A8C\u8BC1\u5931\u8D25\u9884\u7B97\u4E0A\u9650${label}\uFF0C\u9700\u8981\u4F60\u51B3\u5B9A\u662F\u5426\u6388\u4E88\u65B0\u7684\u6709\u9650\u7A97\u53E3\u3002`;
		    } else if (category === "rework-limit") {
		      const roleRef = runtime?.stop?.evidenceRefs.find((ref) => ref.startsWith("rework-role:"))?.slice("rework-role:".length);
		      const role = roleRef ? roleRef.toUpperCase() : "\u8BC4\u5BA1";
		      fact = reason || `${role} \u8FD4\u5DE5\u6B21\u6570\u5DF2\u8FBE\u4E0A\u9650\uFF0C\u9700\u8981\u4F60\u51B3\u5B9A\u662F\u5426\u6388\u4E88\u65B0\u7684\u6709\u9650\u8FD4\u5DE5\u7A97\u53E3\u3002`;
		    } else if (category === "superseded-gate") {
		      fact = reason || "\u5F53\u524D\u5408\u540C\u4FEE\u8BA2\u5DF2\u53D6\u4EE3\u65E7\u8D28\u91CF\u7A97\u53E3\uFF1B\u7EE7\u7EED\u4F1A\u6E05\u7406\u65E7\u95E8\u7981\uFF0C\u4E0D\u4F1A\u8FFD\u52A0\u65B0\u7A97\u53E3\u3002";
		    }
		    const view = decisionViewOf({
		      category,
		      fact,
		      diagnostic,
		      options
		    });
		    return view;
		  }
		  return null;
		}
		function chainDecisionOf(chain, events, tasks, attention, progressLabel, blockedSummary2, acceptance, audit, revisionCandidatesByTask, runtimeOf) {
		  const pendingAudit = audit !== null && !audit.confirmed && !audit.resolved;
		  if (attention !== "human-decision" && progressLabel !== "\u5F85\u5BA1\u6279" && progressLabel !== "\u5F85\u4EBA\u5DE5\u9A8C\u6536" && !pendingAudit) return null;
		  if (chain.status === "planning") {
		    const cardEvent = latestEventOf(events, (event) => event.chainId === chain.id && (event.kind === "spec-card/created" || event.kind === "spec-card/approved"));
		    if (cardEvent?.kind === "spec-card/created") {
		      const title = typeof cardEvent.payload["title"] === "string" && cardEvent.payload["title"].trim() ? cardEvent.payload["title"].trim() : chain.title;
		      return decisionViewOf({
		        category: "spec-approval",
		        fact: `\u89C4\u683C\u300C${title}\u300D\u5DF2\u751F\u6210\uFF0C\u7B49\u5F85\u5BA1\u6279\uFF1B\u672A\u6279\u51C6\u524D\u4E0D\u4F1A\u521B\u5EFA\u6267\u884C\u5361\u3002`,
		        options: [SPEC_APPROVAL_OPTION]
		      });
		    }
		  }
		  if (chain.status === "awaiting-human-acceptance") {
		    const mandatory = acceptance?.scenarios.filter((scenario) => scenario.mandatory).length ?? 0;
		    const fact2 = mandatory > 0 ? `\u5019\u9009\u4EA4\u4ED8\u5DF2\u901A\u8FC7\u72EC\u7ACB\u8BC4\u5BA1\uFF0C${mandatory} \u4E2A\u5FC5\u9A8C\u573A\u666F\u5F85\u4F60\u9A8C\u6536\uFF1B\u901A\u8FC7\u524D\u4E0D\u4F1A\u521B\u5EFA W3\u3002` : "\u5019\u9009\u4EA4\u4ED8\u5DF2\u901A\u8FC7\u72EC\u7ACB\u8BC4\u5BA1\uFF0C\u7B49\u5F85\u4F60\u786E\u8BA4\u9A8C\u6536\uFF1B\u901A\u8FC7\u524D\u4E0D\u4F1A\u521B\u5EFA W3\u3002";
		    return decisionViewOf({
		      category: "human-acceptance",
		      fact: fact2,
		      options: ACCEPTANCE_OPTIONS
		    });
		  }
		  if (audit && !audit.confirmed && !audit.resolved) {
		    return decisionViewOf({
		      category: "audit-confirmation",
		      fact: `\u6536\u5C3E\u5BA1\u8BA1\u53D1\u73B0 ${audit.evidenceCount} \u6761\u5F85\u5904\u7406\u95EE\u9898\uFF1B\u786E\u8BA4\u524D\u6700\u7EC8\u6C47\u62A5\u4FDD\u6301\u963B\u585E\u3002`,
		      options: [AUDIT_OPTION]
		    });
		  }
		  if (chain.status === "blocked") {
		    const latest = latestEventOf(events, (event) => event.chainId === chain.id && event.kind === "chain/blocked");
		    const reason2 = typeof latest?.payload["reason"] === "string" ? latest.payload["reason"].trim() : "";
		    const category2 = decisionCategoryOf(reason2, null, null, chain.status);
		    const view = decisionViewOf({
		      category: category2,
		      fact: reason2 || "\u94FE\u8DEF\u5DF2\u963B\u585E\uFF0C\u9700\u8981\u4F60\u51B3\u5B9A\u662F\u5426\u6062\u590D\u3002",
		      diagnostic: reason2 || blockedSummary2
		    });
		    return {
		      ...view,
		      options: ["\u4EBA\u5DE5\u6062\u590D\u94FE\u8DEF\uFF08\u9700\u586B\u5199\u6062\u590D\u7406\u7531\uFF09"],
		      suggestion: view.suggestion ?? "\u5148\u6838\u5BF9\u963B\u585E\u539F\u56E0\u4E0E\u5DF2\u5B8C\u6210\u8FDB\u5EA6\uFF0C\u518D\u51B3\u5B9A\u662F\u5426\u4EBA\u5DE5\u6062\u590D\u94FE\u8DEF\u3002"
		    };
		  }
		  const humanTasks = tasks.filter((task) => task.status === "blocked" || task.status === "failed" || task.status === "interrupted");
		  const attentionOf = (task) => taskAttentionOf(task, events, runtimeOf?.(task) ?? null);
		  const first = humanTasks.find((task) => attentionOf(task).kind === "human-decision");
		  if (!first) return null;
		  const taskAttention = attentionOf(first);
		  const failure = taskFailurePayloadOf(first, events);
		  const reason = (taskAttention.reason || failure.reason).trim();
		  const category = decisionCategoryOf(reason, first.status, runtimeOf?.(first) ?? null, chain.status, failure.category, failure.failureFactCode);
		  const humanCount = humanTasks.filter((task) => attentionOf(task).kind === "human-decision").length;
		  if (category === "d-revision-approval") {
		    const candidateId = pendingRevisionCandidateId(first, events, failure, revisionCandidatesByTask?.get(first.id));
		    const detail = dRevisionDecisionFact(candidateId);
		    return decisionViewOf({
		      category,
		      fact: humanCount > 1 ? `\u672C\u94FE\u6709 ${humanCount} \u4E2A\u5F85\u51B3\u5B9A\u4E8B\u9879\uFF1B\u5148\u5904\u7406\u300C${first.title}\u300D\uFF1A${detail}` : detail,
		      diagnostic: reason || null,
		      options: [revisionApprovalOption(candidateId)]
		    });
		  }
		  const fact = humanCount > 1 ? `\u672C\u94FE\u6709 ${humanCount} \u4E2A\u5F85\u51B3\u5B9A\u4E8B\u9879\uFF1B\u5148\u5904\u7406\u300C${first.title}\u300D\uFF1A${reason || "\u9700\u8981\u4F60\u505A\u51FA\u4E1A\u52A1\u51B3\u5B9A\u3002"}` : reason || "\u5F53\u524D\u4EFB\u52A1\u9700\u8981\u4F60\u505A\u51FA\u4E1A\u52A1\u51B3\u5B9A\u3002";
		  return decisionViewOf({
		    category,
		    fact,
		    diagnostic: reason || null
		  });
		}
		function taskWaitingOf(task, chain, events, runtime, chainTasks = [], chainProgress) {
		  const attention = taskAttentionOf(task, events, runtime);
		  const upstream = runtime?.waitingFor ?? null;
		  if (task.status === "archived") {
		    return { waitingFor: "\u65E0", nextStep: "\u65E0\u9700\u5904\u7406\uFF08\u5386\u53F2\u8BB0\u5F55\u53EA\u8BFB\uFF09", risk: null };
		  }
		  if (task.status === "done") {
		    if (runtime?.stop?.code === "rework-limit") {
		      const action = runtime.actions.find((candidate) => candidate.kind === "continue");
		      if (action?.kind === "continue" && action.grantsWindow === false) {
		        return {
		          waitingFor: "\u65E7\u8FD4\u5DE5\u95E8\u7981\u5F85\u6E05\u7406",
		          nextStep: "\u65E7\u7A97\u53E3\u5DF2\u88AB\u5408\u540C\u4FEE\u8BA2\u53D6\u4EE3\uFF0C\u7EE7\u7EED\u53EA\u4F1A\u6E05\u7406\u95E8\u7981\uFF0C\u4E0D\u4F1A\u8FFD\u52A0\u65B0\u7A97\u53E3",
		          risk: runtime.stop.detail || null
		        };
		      }
		      return {
		        waitingFor: "\u8FD4\u5DE5\u7A97\u53E3\u5BA1\u6279",
		        nextStep: action?.target.kind === "orchestration" ? "\u5728\u8BC4\u5BA1\u5361\u6279\u51C6\u65B0\u589E\u8FD4\u5DE5\u7A97\u53E3\uFF0C\u7CFB\u7EDF\u968F\u540E\u751F\u6210\u4E0B\u4E00\u8F6E\u8FD4\u5DE5" : "\u6838\u5BF9\u5F53\u524D\u8FD4\u5DE5\u9884\u7B97\u4E0E\u5BBF\u4E3B\u72B6\u6001\u540E\u518D\u7EE7\u7EED",
		        risk: runtime.stop.detail || null
		      };
		    }
		    if (chainProgress === "\u6574\u94FE\u5B8C\u6210") {
		      return { waitingFor: "\u65E0\uFF08\u6574\u94FE\u5DF2\u5B8C\u6210\uFF09", nextStep: "\u65E0\u9700\u64CD\u4F5C", risk: null };
		    }
		    if (chainProgress) {
		      const nextStep = chainProgress === "\u5F85\u4EBA\u5DE5\u9A8C\u6536" ? "\u7B49\u5F85\u4F60\u5728\u94FE\u7EA7\u9A8C\u6536\u9762\u677F\u9010\u9879\u786E\u8BA4\u5FC5\u9A8C\u573A\u666F" : chainProgress === "\u5F85\u5BA1\u6279" ? "\u7B49\u5F85\u4F60\u5728\u89C4\u683C\u5361\u5B8C\u6210\u5BA1\u6279" : chainProgress === "\u7CFB\u7EDF\u6536\u5C3E\u4E2D" ? "\u7B49\u5F85\u7CFB\u7EDF\u5B8C\u6210\u6536\u5C3E\uFF0C\u65E0\u9700\u64CD\u4F5C" : chainProgress === "\u7CFB\u7EDF\u5904\u7406\u4E2D" ? "\u7B49\u5F85\u7CFB\u7EDF\u5904\u7406\uFF0C\u65E0\u9700\u64CD\u4F5C" : chainProgress === "\u5F85\u4F60\u51B3\u5B9A" ? "\u67E5\u770B\u94FE\u8DEF\u4E2D\u5F85\u4F60\u51B3\u5B9A\u7684\u4E8B\u9879" : chainProgress === "\u5DF2\u6682\u505C" ? "\u6309\u9700\u6062\u590D\u6682\u505C\u7684\u4EFB\u52A1" : "\u7B49\u5F85\u540E\u7EED\u9636\u6BB5\u63A8\u8FDB";
		      return { waitingFor: `\u6574\u94FE\uFF1A${chainProgress}`, nextStep, risk: null };
		    }
		    return { waitingFor: "\u65E0", nextStep: "\u7B49\u5F85\u540E\u7EED\u9636\u6BB5\u63A8\u8FDB", risk: null };
		  }
		  if (runtime?.v2 && attention.kind === "system" && !upstream) {
		    if (task.status === "blocked") {
		      const available = runtime.actions.some((action) => action.kind === "disposition");
		      return { waitingFor: "\u963B\u585E\u6761\u4EF6\u590D\u6838", risk: null, nextStep: available ? "\u6761\u4EF6\u6062\u590D\u540E\u53EF\u7533\u8BF7\u89E3\u9664\u963B\u585E\uFF0C\u7CFB\u7EDF\u5C06\u91CD\u65B0\u6838\u9A8C" : "\u5F53\u524D\u6CA1\u6709\u53EF\u7528\u7684\u89E3\u9664\u8BC1\u660E\uFF0C\u8BF7\u6838\u5BF9\u539F\u59CB\u8BCA\u65AD\u548C\u8FD0\u884C\u8BB0\u5F55" };
		    }
		    if (task.status === "interrupted") {
		      if (runtime.actions.some((action) => action.kind === "rotate-session")) return {
		        waitingFor: "\u4F1A\u8BDD\u5DF2\u4E0D\u53EF\u6062\u590D",
		        risk: null,
		        nextStep: "\u4EBA\u5DE5\u786E\u8BA4\u540E\u6362\u65B0\u4F1A\u8BDD\u7EE7\u7EED\uFF1A\u539F\u5361\u4E0E\u4F9D\u8D56\u4FDD\u6301\u4E0D\u53D8\uFF0C\u65E7\u4F1A\u8BDD\u8BB0\u5F55\u4FDD\u7559"
		      };
		      return {
		        waitingFor: "\u65E7\u4F1A\u8BDD\u505C\u6B62\u8BC1\u660E",
		        risk: null,
		        nextStep: runtime.actions.some((action) => action.kind === "continue") ? "\u53EF\u4ECE\u539F\u5361\u7EE7\u7EED\uFF0C\u542F\u52A8\u524D\u5C06\u6838\u9A8C\u65E7\u4F1A\u8BDD\u5DF2\u505C\u6B62" : "\u5148\u6838\u5BF9\u5BBF\u4E3B\u8FD0\u884C\u8BB0\u5F55\u548C\u4F1A\u8BDD\u8EAB\u4EFD\uFF0C\u907F\u514D\u91CD\u590D\u6267\u884C"
		      };
		    }
		  }
		  if (attention.kind === "system") {
		    return {
		      waitingFor: upstream ? `\u4E0A\u6E38\u4EFB\u52A1 ${upstream.taskId}` : "\u7B49\u5F85\u7CFB\u7EDF\u81EA\u52A8\u6062\u590D",
		      nextStep: "\u65E0\u9700\u64CD\u4F5C\uFF1B\u7CFB\u7EDF\u6216 Agent \u4F1A\u5728\u6388\u6743\u5185\u81EA\u52A8\u6062\u590D",
		      risk: null
		    };
		  }
		  if (attention.kind === "paused") {
		    return { waitingFor: "\u5DF2\u6309\u4F60\u7684\u64CD\u4F5C\u6682\u505C", nextStep: "\u6309\u9700\u6062\u590D\u6267\u884C\u6216\u4FDD\u6301\u6682\u505C", risk: null };
		  }
		  if (attention.kind === "human-decision") {
		    const failure = taskFailurePayloadOf(task, events);
		    const category = decisionCategoryOf(
		      (attention.reason || failure.reason).trim(),
		      task.status,
		      runtime,
		      chain.status,
		      failure.category,
		      failure.failureFactCode
		    );
		    return {
		      waitingFor: category === "d-revision-approval" ? "\u7B49\u5F85\u65B9\u6CD5\u4FEE\u8BA2\u5BA1\u6279" : "\u7B49\u5F85\u4F60\u7684\u51B3\u5B9A",
		      nextStep: category === "d-revision-approval" ? "\u5728\u62E5\u6709\u8005\u4E3B\u4F1A\u8BDD\u901A\u8FC7 Ask Me \u5BF9\u7CBE\u786E\u4FEE\u8BA2\u5019\u9009\u6279\u51C6\u6216\u62D2\u7EDD" : "\u67E5\u770B\u672C\u5361\u4E8B\u5B9E\u3001\u9009\u9879\u4E0E\u540E\u679C\u540E\u4F5C\u51FA\u51B3\u5B9A",
		      risk: category !== "unknown" && category !== "paused" ? attention.reason || null : null
		    };
		  }
		  if (upstream) {
		    return {
		      waitingFor: `\u4E0A\u6E38\u4EFB\u52A1 ${upstream.taskId}`,
		      nextStep: "\u7B49\u5F85\u4E0A\u6E38\u6062\u590D\u6216\u89E3\u9664\u540E\u7EE7\u7EED",
		      risk: upstream.stop?.detail ?? null
		    };
		  }
		  if (chain.status === "awaiting-human-acceptance") {
		    return {
		      waitingFor: "\u7B49\u5F85\u4EBA\u5DE5\u9A8C\u6536",
		      nextStep: "\u5728\u94FE\u7EA7\u9A8C\u6536\u9762\u677F\u9010\u9879\u786E\u8BA4\u5FC5\u9A8C\u573A\u666F",
		      risk: "\u672A\u901A\u8FC7\u4EBA\u5DE5\u9A8C\u6536\u524D\u4E0D\u4F1A\u521B\u5EFA W3"
		    };
		  }
		  if (chain.status === "planning") {
		    const cardEvent = latestEventOf(events, (event) => event.chainId === chain.id && (event.kind === "spec-card/created" || event.kind === "spec-card/approved"));
		    if (cardEvent?.kind === "spec-card/created") {
		      return { waitingFor: "\u7B49\u5F85\u89C4\u683C\u5BA1\u6279", nextStep: "\u6838\u5BF9\u89C4\u683C\u5185\u5BB9\u540E\u6279\u51C6\u6216\u9000\u56DE\u4FEE\u8BA2", risk: null };
		    }
		  }
		  if (task.status === "running") {
		    return { waitingFor: "Agent \u6267\u884C\u4E2D", nextStep: "\u7B49\u5F85\u5F53\u524D\u9636\u6BB5\u5B8C\u6210", risk: null };
		  }
		  return {
		    waitingFor: "\u7B49\u5F85\u8C03\u5EA6\u6216\u4E0A\u6E38\u4EA4\u4ED8",
		    nextStep: chainProgress && chainProgress !== "\u8FDB\u884C\u4E2D" ? `\u6574\u94FE\uFF1A${chainProgress}` : "\u7B49\u5F85\u4E0B\u4E00\u9636\u6BB5\u63A8\u8FDB",
		    risk: null
		  };
		}
		function chainWaitingOf(input, tasks = []) {
		  const { chain, attention, progressLabel, blockedSummary: blockedSummary2, acceptance, audit, mergeWarnings = [], decisionRisk } = input;
		  if (audit && !audit.confirmed && !audit.resolved) {
		    return {
		      waitingFor: "\u7B49\u5F85\u4F60\u786E\u8BA4\u4EA7\u7269\u5F52\u5C5E",
		      nextStep: "\u6838\u5BF9\u6536\u5C3E\u5BA1\u8BA1\u8BC1\u636E\u540E\u786E\u8BA4\uFF0C\u89E3\u9664\u6700\u7EC8\u6C47\u62A5\u963B\u585E",
		      risk: `\u6536\u5C3E\u5BA1\u8BA1\u53D1\u73B0 ${audit.evidenceCount} \u6761\u5F85\u5904\u7406\u95EE\u9898`
		    };
		  }
		  if (chain.status === "completed") {
		    return { waitingFor: "\u65E0\uFF08\u6574\u94FE\u5B8C\u6210\uFF09", nextStep: "\u65E0\u9700\u64CD\u4F5C", risk: null };
		  }
		  if (chain.status === "aborted") {
		    return { waitingFor: "\u65E0\uFF08\u94FE\u8DEF\u5DF2\u4E2D\u6B62\uFF09", nextStep: "\u65E0\u9700\u64CD\u4F5C", risk: null };
		  }
		  if (chain.status === "awaiting-human-acceptance") {
		    const mandatory = acceptance?.scenarios.filter((scenario) => scenario.mandatory).length ?? 0;
		    return {
		      waitingFor: "\u7B49\u5F85\u4EBA\u5DE5\u9A8C\u6536",
		      nextStep: "\u9010\u9879\u786E\u8BA4\u5FC5\u9A8C\u573A\u666F\u540E\u63A5\u53D7\uFF0C\u6216\u63D0\u4EA4\u95EE\u9898\u6279\u6B21\u8FDB\u5165\u8FD4\u5DE5",
		      risk: mandatory > 0 ? `${mandatory} \u4E2A\u5FC5\u9A8C\u573A\u666F\u672A\u901A\u8FC7\u524D\u4E0D\u4F1A\u521B\u5EFA W3` : "\u672A\u901A\u8FC7\u4EBA\u5DE5\u9A8C\u6536\u524D\u4E0D\u4F1A\u521B\u5EFA W3"
		    };
		  }
		  if (chain.status === "planning") {
		    if (progressLabel === "\u5F85\u5BA1\u6279") {
		      return { waitingFor: "\u7B49\u5F85\u89C4\u683C\u5BA1\u6279", nextStep: "\u6838\u5BF9\u89C4\u683C\u5185\u5BB9\u540E\u6279\u51C6\u6216\u9000\u56DE\u4FEE\u8BA2", risk: null };
		    }
		    return { waitingFor: "\u89C4\u5212\u4E2D", nextStep: "\u7B49\u5F85\u89C4\u683C\u4E0E\u8BA1\u5212\u751F\u6210", risk: null };
		  }
		  if (chain.status === "awaiting-merge-confirm") {
		    return {
		      waitingFor: "\u7CFB\u7EDF\u6536\u5C3E\u4E2D",
		      nextStep: "\u65E0\u9700\u64CD\u4F5C\uFF1B\u7B49\u5F85\u7CFB\u7EDF\u5B8C\u6210\u5408\u5165\u4E0E\u6536\u5C3E",
		      risk: mergeWarnings.length > 0 ? mergeWarnings[0] : null
		    };
		  }
		  if (attention === "system") {
		    return {
		      waitingFor: "\u7B49\u5F85\u7CFB\u7EDF\u81EA\u52A8\u6062\u590D",
		      nextStep: "\u65E0\u9700\u64CD\u4F5C\uFF1B\u7CFB\u7EDF\u6216 Agent \u4F1A\u5728\u6388\u6743\u5185\u81EA\u52A8\u6062\u590D",
		      risk: null
		    };
		  }
		  if (attention === "human-decision") {
		    return {
		      waitingFor: "\u7B49\u5F85\u4F60\u7684\u51B3\u5B9A",
		      nextStep: "\u67E5\u770B\u672C\u94FE\u4E8B\u5B9E\u3001\u9009\u9879\u4E0E\u540E\u679C\u540E\u4F5C\u51FA\u51B3\u5B9A",
		      risk: decisionRisk ?? blockedSummary2 ?? null
		    };
		  }
		  if (attention === "paused") {
		    return { waitingFor: "\u5DF2\u6682\u505C", nextStep: "\u6309\u9700\u6062\u590D\u6682\u505C\u7684\u4EFB\u52A1", risk: null };
		  }
		  if (chain.status === "blocked") {
		    return {
		      waitingFor: "\u7B49\u5F85\u4EBA\u5DE5\u6062\u590D\u94FE\u8DEF",
		      nextStep: "\u6838\u5BF9\u963B\u585E\u539F\u56E0\u540E\u51B3\u5B9A\u662F\u5426\u6062\u590D\u94FE\u8DEF",
		      risk: blockedSummary2
		    };
		  }
		  const active = tasks.find((task) => task.status === "running");
		  if (active) {
		    return {
		      waitingFor: `\u4EFB\u52A1\u300C${active.title}\u300D\u6267\u884C\u4E2D`,
		      nextStep: "\u7B49\u5F85\u5F53\u524D\u9636\u6BB5\u5B8C\u6210",
		      risk: null
		    };
		  }
		  const pending = tasks.find((task) => task.status === "blocked" || task.status === "failed" || task.status === "interrupted");
		  if (pending) {
		    return {
		      waitingFor: "\u7B49\u5F85\u4EBA\u5DE5\u6062\u590D\u94FE\u8DEF",
		      nextStep: "\u6838\u5BF9\u963B\u585E\u539F\u56E0\u540E\u51B3\u5B9A\u662F\u5426\u6062\u590D\u94FE\u8DEF",
		      risk: blockedSummary2
		    };
		  }
		  return {
		    waitingFor: "\u7B49\u5F85\u4E0B\u4E00\u9636\u6BB5",
		    nextStep: "\u7B49\u5F85\u7F16\u6392\u5668\u63A8\u8FDB",
		    risk: null
		  };
		}
		function relatedIds(state, chainId, selectedTaskId) {
		  const set = /* @__PURE__ */ new Set();
		  const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chainId);
		  const byId = new Map(chainTasks.map((t) => [t.id, t]));
		  const childrenBy = /* @__PURE__ */ new Map();
		  for (const t of chainTasks) {
		    for (const p of t.parents) {
		      const list2 = childrenBy.get(p) ?? [];
		      list2.push(t.id);
		      childrenBy.set(p, list2);
		    }
		  }
		  if (!byId.has(selectedTaskId)) return set;
		  set.add(selectedTaskId);
		  let frontier = [selectedTaskId];
		  while (frontier.length > 0) {
		    const next = [];
		    for (const id of frontier) {
		      const t = byId.get(id);
		      if (!t) continue;
		      for (const p of t.parents) if (byId.has(p) && !set.has(p)) {
		        set.add(p);
		        next.push(p);
		      }
		      for (const c of childrenBy.get(id) ?? []) if (byId.has(c) && !set.has(c)) {
		        set.add(c);
		        next.push(c);
		      }
		    }
		    frontier = next;
		  }
		  return set;
		}
		function sortRankOf(chain, tasks) {
		  if (chain.status === "blocked") return 0;
		  if (tasks.some((t) => t.status === "blocked" || t.status === "failed")) return 0;
		  if (chain.status === "executing" || chain.status === "awaiting-human-acceptance") return 1;
		  if (chain.status === "awaiting-merge-confirm") return 2;
		  if (chain.status === "planning") return 3;
		  return 4;
		}
		function deriveWorkflowBoard(state, opts) {
		  const filter = opts.statusFilter ?? /* @__PURE__ */ new Set();
		  const views = [];
		  const pendingRevisions2 = /* @__PURE__ */ new Map();
		  for (const request of state.contracts?.revisionRequests.values() ?? []) {
		    if (state.contracts?.recoveries.get(`revision:${request.candidate.id}`)?.step !== "requested") continue;
		    const list2 = pendingRevisions2.get(request.taskId) ?? [];
		    list2.push(request.candidate);
		    pendingRevisions2.set(request.taskId, list2);
		  }
		  for (const request of pendingRevisionFacts(state)) {
		    if (pendingRevisions2.has(request.taskId)) continue;
		    pendingRevisions2.set(request.taskId, [{ id: request.candidateId }]);
		  }
		  for (const chain of state.chains.values()) {
		    const chainTasks = [...state.tasks.values()].filter((t) => t.chainId === chain.id);
		    const st = chainFilterStateOf(chain, chainTasks);
		    const archived = st.archived;
		    const matchesFilter = filter.has("executing") && st.executing || filter.has("awaiting-merge-confirm") && st.awaitingMergeConfirm || filter.has("blocked") && st.blocked || filter.has("failed") && st.failed || filter.has("completed") && st.completed;
		    const selectedInChain = opts.selectedTaskId != null && chainTasks.some((t) => t.id === opts.selectedTaskId);
		    if (selectedInChain) {
		    } else if (filter.size > 0) {
		      if (!matchesFilter) continue;
		    } else if (archived) continue;
		    const ordered = taskOrder(chainTasks, state);
		    const related = opts.selectedTaskId ? relatedIds(state, chain.id, opts.selectedTaskId) : /* @__PURE__ */ new Set();
		    let lastActivityAt = chain.createdAt;
		    for (const ev of state.events) {
		      if (ev.chainId === chain.id) lastActivityAt = Math.max(lastActivityAt, ev.at);
		    }
		    const auditRec = state.auditWarnings.get(chain.id);
		    const closeout = closeoutViewOf(chain.id, chainTasks, state.events, chain.status === "completed");
		    const runtimeOf = (task) => buildRuntimeView(state, task);
		    const taskAttentions = new Map(ordered.map((task) => [task.id, taskAttentionOf(task, state.events, runtimeOf(task))]));
		    const chainAttention = chainAttentionKind(chain, chainTasks, state.events, runtimeOf, taskAttentions);
		    const chainProgress = chainProgressLabel(chain, state.events, chainTasks, runtimeOf, taskAttentions);
		    const acceptance = acceptanceViewOf(chain.id, state);
		    const audit = auditRec ? {
		      warned: true,
		      confirmed: auditRec.confirmedAt !== null,
		      resolved: auditRec.resolvedAt !== null,
		      evidenceCount: auditRec.evidence.length,
		      evidence: auditRec.evidence
		    } : null;
		    const chainDecision = chainDecisionOf(
		      chain,
		      state.events,
		      chainTasks,
		      chainAttention,
		      chainProgress,
		      blockedSummary(chain.id, state),
		      acceptance,
		      audit,
		      pendingRevisions2,
		      runtimeOf
		    );
		    const chainWaiting = chainWaitingOf({
		      chain,
		      attention: chainAttention,
		      progressLabel: chainProgress,
		      blockedSummary: blockedSummary(chain.id, state),
		      acceptance,
		      audit,
		      mergeWarnings: closeout.warnings,
		      decisionRisk: chainDecision?.diagnostic ?? null
		    }, chainTasks);
		    views.push({
		      chain,
		      sortRank: sortRankOf(chain, chainTasks),
		      lastActivityAt,
		      blockedSummary: blockedSummary(chain.id, state),
		      attention: chainAttention,
		      progressLabel: chainProgress,
		      mergeWarnings: closeout.warnings,
		      closeoutNotices: closeout.notices,
		      closeoutStatus: closeout.status,
		      audit,
		      acceptance,
		      waiting: chainWaiting,
		      decision: chainDecision,
		      tasks: ordered.map((task) => {
		        const runtime = runtimeOf(task);
		        const attention = taskAttentions.get(task.id);
		        return {
		          task,
		          contractEvidence: contractEvidenceOf(task, chain, state.events),
		          phase: phaseOf(task, ordered),
		          statusLabel: statusLabelOf(task.status),
		          attention: attention.kind,
		          progressLabel: progressLabelOfAttention(attention.kind, statusLabelOf(task.status)),
		          activityLabel: activityLabel(task, state, opts.now),
		          // D15/D17：阻塞/失败任务优先展示阻塞原因，其余展示父依赖
		          dependencyLabel: task.status === "blocked" || task.status === "failed" ? String(state.events.findLast((event) => event.taskId === task.id && event.kind === (task.status === "blocked" ? "task/blocked" : "task/failed"))?.payload["reason"] ?? blockedSummary(chain.id, state) ?? "") : task.parents.map((id) => state.tasks.get(id)?.title ?? id).join(", "),
		          lineState: lineStateOf(task, opts.selectedTaskId),
		          selected: task.id === opts.selectedTaskId,
		          related: opts.selectedTaskId === task.id || related.has(task.id),
		          blockInfo: blockInfoOf(task, state.events),
		          runtime,
		          waiting: taskWaitingOf(task, chain, state.events, runtime, chainTasks, chainProgress),
		          decision: taskDecisionOf(task, state.events, attention, runtime, pendingRevisions2.get(task.id))
		        };
		      })
		    });
		  }
		  views.sort((a, b) => a.sortRank - b.sortRank || b.lastActivityAt - a.lastActivityAt);
		  return views;
		}

		// client/WorkflowRail.tsx
		var import_react5 = require("react");

		// client/session-bridge.ts
		var import_react2 = require("react");
		var service = null;
		function setSessionsService(next) {
		  service = next;
		}
		var EMPTY = /* @__PURE__ */ new Set();
		var cache = { source: void 0, ids: EMPTY };
		function useSessionIds() {
		  return (0, import_react2.useSyncExternalStore)(
		    (onChange) => service?.list.subscribe(onChange) ?? (() => {
		    }),
		    () => {
		      if (!service) return EMPTY;
		      const snap = service.list.getSnapshot();
		      if (cache.source !== snap) {
		        const next = snap.ids;
		        const prev = cache.ids;
		        const same = prev.size === next.length && [...next].every((id) => prev.has(id));
		        cache = same ? { source: snap, ids: prev } : { source: snap, ids: new Set(next) };
		      }
		      return cache.ids;
		    },
		    () => EMPTY
		  );
		}
		var navigator = null;
		function setSessionNavigator(next) {
		  navigator = next;
		}
		function openSession(id) {
		  if (navigator) {
		    let viaWorkspace = null;
		    try {
		      viaWorkspace = navigator();
		    } catch {
		      viaWorkspace = null;
		    }
		    if (viaWorkspace) {
		      viaWorkspace.openSession(id);
		      return;
		    }
		  }
		  if (!service) throw new Error("sessions service unavailable");
		  const open = service.open;
		  if (!open) throw new Error("host exposes neither uiWorkspace nor sessions.open; session jump unavailable");
		  open(id);
		}

		// client/BoardCard.tsx
		var import_jsx_runtime = require("react/jsx-runtime");
		function BoardCard(props) {
		  const { view } = props;
		  const { task } = view;
		  const evidence = view.contractEvidence;
		  const blocked = view.lineState === "blocked" && view.dependencyLabel.length > 0;
		  const systemManaged = view.attention === "system" && (task.status === "interrupted" || task.status === "blocked" || task.status === "failed");
		  const progressLabel = view.progressLabel;
		  const sessionIds = useSessionIds();
		  const sessionId = task.resumeSessionId ?? task.sessionId;
		  const runStatus = evidence?.runStatus === "not-run" ? "\u672A\u6267\u884C" : evidence?.runStatus === "failure" ? "\u5931\u8D25" : evidence?.runStatus === "run-fault" ? "\u8FD0\u884C\u6545\u969C" : evidence?.runStatus === "satisfied" ? "\u672C\u6B21\u6267\u884C\u6EE1\u8DB3\uFF08\u975E\u9A8C\u6536\uFF09" : "\u672A\u77E5 / \u963B\u585E";
		  const greenFailures = evidence?.greenFailureCount === null || evidence?.greenFailureLimit === null ? "\u672A\u77E5" : `${evidence?.greenFailureCount}/${evidence?.greenFailureLimit}`;
		  const rounds = (value) => value === null || value === void 0 ? `\u672A\u77E5/${evidence?.reviewRoundLimit ?? 3}` : `${value}/${evidence?.reviewRoundLimit ?? 3}`;
		  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
		    "div",
		    {
		      role: "button",
		      tabIndex: 0,
		      className: `dsh-kb-task dsh-kb-task--${view.lineState}${view.related ? " dsh-kb-task--related" : ""}`,
		      "data-selected": view.selected || void 0,
		      onClick: () => props.onOpen(task.id),
		      onKeyDown: (e) => {
		        if (e.key === "Enter" || e.key === " ") {
		          e.preventDefault();
		          props.onOpen(task.id);
		        }
		      },
		      "aria-label": `${view.phase} ${task.title} ${progressLabel}`,
		      children: [
		        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: `dsh-kb-profile dsh-kb-profile--${task.assignee}`, children: task.assignee.toUpperCase() }),
		        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dsh-kb-task__title", children: task.title }),
		        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "dsh-kb-task__status-row", children: [
		          sessionIds.has(sessionId) && /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
		            "button",
		            {
		              type: "button",
		              className: "dsh-kb-task__session",
		              onClick: (e) => {
		                e.stopPropagation();
		                openSession(sessionId);
		                props.onOpenView?.("chat", sessionId);
		                window.setTimeout(() => props.onOpenView?.("chat", sessionId), 500);
		              },
		              onKeyDown: (e) => {
		                e.stopPropagation();
		              },
		              children: "\u4F1A\u8BDD"
		            }
		          ),
		          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dsh-kb-task__status", children: progressLabel })
		        ] }),
		        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "dsh-kb-task__meta", children: [
		          view.phase,
		          " \xB7 ",
		          view.activityLabel,
		          !blocked && view.dependencyLabel ? ` \xB7 ${view.dependencyLabel}` : ""
		        ] }),
		        view.runtime.stop ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dsh-kb-task__warn", children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: view.runtime.stop.detail }) }) : view.runtime.waitingFor ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dsh-kb-task__warn", children: /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
		          "\u7B49\u5F85\u4E0A\u6E38 ",
		          view.runtime.waitingFor.taskId,
		          view.runtime.waitingFor.stop ? `\uFF1A${view.runtime.waitingFor.stop.detail}` : ""
		        ] }) }) : null,
		        blocked && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "dsh-kb-task__warn", children: [
		          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("svg", { viewBox: "0 0 16 16", width: "12", height: "12", "aria-hidden": "true", children: [
		            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("path", { d: "M8 1.5 14.5 13.5h-13L8 1.5Z", fill: "none", stroke: "currentColor", strokeWidth: "1.5", strokeLinejoin: "round" }),
		            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("path", { d: "M8 6.2v3.6", stroke: "currentColor", strokeWidth: "1.5", strokeLinecap: "round" }),
		            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("circle", { cx: "8", cy: "11.6", r: "0.9", fill: "currentColor" })
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: view.dependencyLabel })
		        ] }),
		        view.blockInfo && !systemManaged && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "dsh-kb-task__blockinfo", "aria-label": "\u963B\u585E\u8BCA\u65AD", children: [
		          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
		            blockCategoryLabel(view.blockInfo.category),
		            " \xB7 ",
		            blockOwnerLabel(view.blockInfo.owner)
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
		            "blocked ",
		            view.blockInfo.blockCount,
		            " \u6B21 \xB7 \u5DF2\u89E3\u9664 ",
		            view.blockInfo.unblockCount,
		            " \u6B21"
		          ] })
		        ] }),
		        systemManaged && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dsh-kb-task__blockinfo", "aria-label": "\u7CFB\u7EDF\u5904\u7406", children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u7CFB\u7EDF\u6B63\u5728\u5904\u7406\uFF0C\u65E0\u9700\u64CD\u4F5C" }) }),
		        view.waiting && (task.status === "running" || task.status === "todo" || task.status === "ready" || task.status === "interrupted" || task.status === "blocked" || task.status === "failed") && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "dsh-kb-task__blockinfo", "aria-label": "\u5F53\u524D\u7B49\u5F85\u4E0E\u4E0B\u4E00\u6B65", children: [
		          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
		            "\u5F53\u524D\u7B49\u5F85\uFF1A",
		            view.waiting.waitingFor
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
		            "\u4E0B\u4E00\u6B65\uFF1A",
		            view.waiting.nextStep
		          ] })
		        ] }),
		        view.decision && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "dsh-kb-task__blockinfo", "aria-label": "\u5F85\u4F60\u51B3\u5B9A\u6458\u8981", children: [
		          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
		            view.decision.title,
		            "\uFF1A",
		            view.decision.fact
		          ] }),
		          view.decision.suggestion ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
		            "\u5EFA\u8BAE\uFF1A",
		            view.decision.suggestion
		          ] }) : null
		        ] }),
		        evidence && task.assignee === "d" && task.mode === "execute" && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "dsh-kb-task__contract", "aria-label": "v2 \u534F\u8BAE\u8BC1\u636E", children: [
		          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
		            "D GREEN\u8FD0\u884C\uFF1A",
		            runStatus
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
		            "D GREEN\u5931\u8D25\uFF1A",
		            greenFailures
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
		            "PT\u771F\u5B9E\u8FD4\u5DE5\uFF1A",
		            rounds(evidence.ptReviewRounds)
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { children: [
		            "DT\u771F\u5B9E\u8FD4\u5DE5\uFF1A",
		            rounds(evidence.dtReviewRounds)
		          ] })
		        ] }),
		        evidence && task.assignee === "pt" && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "dsh-kb-task__contract", children: [
		          "PT\u771F\u5B9E\u8FD4\u5DE5\uFF1A",
		          rounds(evidence.ptReviewRounds)
		        ] }),
		        evidence && task.assignee === "dt" && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { className: "dsh-kb-task__contract", children: [
		          "DT\u771F\u5B9E\u8FD4\u5DE5\uFF1A",
		          rounds(evidence.dtReviewRounds)
		        ] })
		      ]
		    }
		  );
		}

		// client/RenameModal.tsx
		var import_react3 = require("react");
		var import_jsx_runtime2 = require("react/jsx-runtime");
		function RenameModal(props) {
		  const [value, setValue] = (0, import_react3.useState)(props.initialValue);
		  const save = () => {
		    const next = value.trim();
		    if (next) props.onSave(next);
		  };
		  return /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "dsh-kb-rename-overlay", onClick: (e) => {
		    e.stopPropagation();
		    props.onCancel();
		  }, children: /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)(
		    "div",
		    {
		      className: "dsh-kb-rename-modal",
		      role: "dialog",
		      "aria-modal": "true",
		      "aria-label": props.title,
		      onClick: (e) => e.stopPropagation(),
		      children: [
		        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("div", { className: "dsh-kb-rename-modal__label", children: props.title }),
		        /* @__PURE__ */ (0, import_jsx_runtime2.jsx)(
		          "input",
		          {
		            className: "dsh-kb-rename-modal__input",
		            "aria-label": props.title,
		            value,
		            autoFocus: true,
		            onChange: (e) => setValue(e.target.value),
		            onKeyDown: (e) => {
		              if (e.key === "Enter") save();
		              if (e.key === "Escape") props.onCancel();
		            }
		          }
		        ),
		        /* @__PURE__ */ (0, import_jsx_runtime2.jsxs)("div", { className: "dsh-kb-rename-modal__actions", children: [
		          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "dsh-kb-rename-cancel", onClick: props.onCancel, children: "\u53D6\u6D88" }),
		          /* @__PURE__ */ (0, import_jsx_runtime2.jsx)("button", { type: "button", className: "dsh-kb-rename-save", onClick: save, children: "\u4FDD\u5B58" })
		        ] })
		      ]
		    }
		  ) });
		}

		// client/AcceptancePanel.tsx
		var import_react4 = require("react");
		var import_jsx_runtime3 = require("react/jsx-runtime");
		var STATUS_LABEL2 = {
		  pending: "\u5F85\u9A8C",
		  passed: "\u901A\u8FC7",
		  failed: "\u95EE\u9898",
		  unverifiable: "\u6682\u65E0\u6CD5\u9A8C\u8BC1"
		};
		function AcceptancePanel(props) {
		  const key = JSON.stringify([props.view.round, props.view.candidateDigest]);
		  return /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(AcceptancePanelRound, { ...props }, key);
		}
		function AcceptancePanelRound(props) {
		  const { view } = props;
		  const staleAcceptance = view.accepted !== null && (view.accepted.round !== view.round || view.accepted.candidateDigest !== view.candidateDigest);
		  const [notes, setNotes] = (0, import_react4.useState)(view.draft.notes.join("\n"));
		  const [issueRef, setIssueRef] = (0, import_react4.useState)("");
		  const [issueDetail, setIssueDetail] = (0, import_react4.useState)("");
		  const [collected, setCollected] = (0, import_react4.useState)(view.draft.issues);
		  const [judgement, setJudgement] = (0, import_react4.useState)({});
		  const draftResults = view.scenarios.map((scenario) => ({
		    ref: scenario.ref,
		    status: judgement[scenario.ref] ?? (staleAcceptance ? "pending" : scenario.status)
		  }));
		  const [busy, setBusy] = (0, import_react4.useState)(false);
		  const [error, setError] = (0, import_react4.useState)(null);
		  const [ok, setOk] = (0, import_react4.useState)(false);
		  const allJudgedPassed = view.scenarios.every(
		    (scenario) => !scenario.mandatory || (judgement[scenario.ref] ?? (staleAcceptance ? "pending" : scenario.status)) === "passed"
		  );
		  const hasUncollectedIssue = Boolean(issueRef.trim() || issueDetail.trim());
		  const hasFailedScenario = draftResults.some((result) => result.status === "failed");
		  const accepted = view.accepted !== null && !staleAcceptance;
		  const run = async (action) => {
		    setBusy(true);
		    setError(null);
		    setOk(false);
		    try {
		      await action();
		      setOk(true);
		    } catch (err) {
		      setError(String(err));
		    } finally {
		      setBusy(false);
		    }
		  };
		  return /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("section", { className: "dsh-kb-acceptance", "aria-label": "\u5F85\u4EBA\u5DE5\u9A8C\u6536", children: [
		    /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("header", { className: "dsh-kb-acceptance-head", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("strong", { children: "\u5F85\u4EBA\u5DE5\u9A8C\u6536 \xB7 \u9700\u8981\u4F60\u51B3\u5B9A" }),
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("span", { className: "dsh-kb-acceptance-meta", children: [
		        "\u5019\u9009 ",
		        view.candidateDigest.slice(0, 12),
		        " \xB7 \u7B2C ",
		        view.round,
		        " \u8F6E"
		      ] })
		    ] }),
		    /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("ul", { className: "dsh-kb-acceptance-scenarios", children: view.scenarios.map((scenario) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("li", { className: "dsh-kb-acceptance-scenario", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "dsh-kb-acceptance-ref", children: scenario.ref }),
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "dsh-kb-acceptance-expected", children: scenario.expected }),
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "dsh-kb-acceptance-operation", children: scenario.operation }),
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
		        "span",
		        {
		          className: "dsh-kb-acceptance-status dsh-kb-acceptance-status-" + (staleAcceptance ? "pending" : scenario.status),
		          "data-status": staleAcceptance ? "pending" : scenario.status,
		          children: STATUS_LABEL2[staleAcceptance ? "pending" : scenario.status]
		        }
		      ),
		      scenario.mandatory ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "dsh-kb-acceptance-required", children: "\u5FC5\u9A8C" }) : null
		    ] }, scenario.ref)) }),
		    view.batches.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "dsh-kb-acceptance-batches", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { className: "dsh-kb-acceptance-batches-label", children: "\u95EE\u9898\u6279\u6B21" }),
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("ul", { children: view.batches.map((batch) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("li", { children: [
		        "\u7B2C ",
		        batch.round,
		        " \u8F6E \xB7 ",
		        batch.issues.length,
		        " \u4E2A\u95EE\u9898 \xB7 \u8FD9\u4E00\u6279\u751F\u6210\u4E00\u5F20\u8FD4\u5DE5\u5361"
		      ] }, batch.batchId)) })
		    ] }) : null,
		    !accepted ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "dsh-kb-acceptance-actions", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { className: "dsh-kb-acceptance-field", children: [
		        "\u8BA8\u8BBA\uFF08\u53EA\u4FDD\u5B58\u8349\u7A3F\uFF0C\u4E0D\u7B97\u901A\u8FC7\uFF09",
		        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
		          "textarea",
		          {
		            value: notes,
		            onChange: (event) => setNotes(event.target.value),
		            rows: 2
		          }
		        )
		      ] }),
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
		        "button",
		        {
		          type: "button",
		          disabled: busy || !notes.trim() || !props.onSaveDraft,
		          onClick: () => void run(async () => {
		            await props.onSaveDraft?.(notes.trim(), draftResults, collected);
		          }),
		          children: "\u4FDD\u5B58\u8349\u7A3F"
		        }
		      ),
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { className: "dsh-kb-acceptance-field", children: [
		        "\u95EE\u9898\u573A\u666F",
		        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
		          "input",
		          {
		            value: issueRef,
		            onChange: (event) => setIssueRef(event.target.value),
		            placeholder: "S-1"
		          }
		        )
		      ] }),
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { className: "dsh-kb-acceptance-field", children: [
		        "\u95EE\u9898\u8BF4\u660E",
		        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
		          "input",
		          {
		            value: issueDetail,
		            onChange: (event) => setIssueDetail(event.target.value)
		          }
		        )
		      ] }),
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
		        "button",
		        {
		          type: "button",
		          disabled: busy || !issueRef.trim() || !issueDetail.trim() || !props.onSubmitIssues,
		          onClick: () => {
		            setCollected((current) => [...current, { ref: issueRef.trim(), detail: issueDetail.trim() }]);
		            setIssueRef("");
		            setIssueDetail("");
		          },
		          children: "\u52A0\u5165\u8FD9\u4E00\u6279"
		        }
		      ),
		      collected.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "dsh-kb-acceptance-collected", children: [
		        /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("span", { children: [
		          "\u8FD9\u4E00\u6279 ",
		          collected.length,
		          " \u4E2A\u95EE\u9898\uFF08\u63D0\u4EA4\u540E\u751F\u6210\u4E00\u5F20\u8FD4\u5DE5\u5361\uFF09"
		        ] }),
		        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("ul", { children: collected.map((issue, index) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("li", { children: [
		          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { children: issue.ref }),
		          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { children: issue.detail }),
		          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
		            "button",
		            {
		              type: "button",
		              disabled: busy,
		              onClick: () => setCollected((current) => current.filter((_, position) => position !== index)),
		              children: "\u79FB\u9664"
		            }
		          )
		        ] }, issue.ref + ":" + index)) }),
		        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
		          "button",
		          {
		            type: "button",
		            disabled: busy || !props.onSubmitIssues || hasUncollectedIssue,
		            onClick: () => void run(async () => {
		              await props.onSubmitIssues?.(collected);
		              setCollected([]);
		            }),
		            children: "\u63D0\u4EA4\u8FD9\u4E00\u6279\u95EE\u9898"
		          }
		        )
		      ] }) : null,
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("div", { className: "dsh-kb-acceptance-judgement", children: [
		        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { children: "\u9010\u9879\u8BB0\u5F55\uFF08\u5F85\u9A8C\u548C\u6682\u7F13\u90FD\u4E0D\u7B97\u901A\u8FC7\uFF09" }),
		        view.scenarios.map((scenario) => /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("label", { className: "dsh-kb-acceptance-judgement-row", children: [
		          /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("span", { children: scenario.ref }),
		          /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)(
		            "select",
		            {
		              value: judgement[scenario.ref] ?? (staleAcceptance ? "pending" : scenario.status),
		              disabled: busy,
		              onChange: (event) => setJudgement((current) => ({ ...current, [scenario.ref]: event.target.value })),
		              children: [
		                /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("option", { value: "pending", children: "\u5F85\u9A8C / \u6682\u7F13" }),
		                /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("option", { value: "passed", children: "\u901A\u8FC7" }),
		                /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("option", { value: "failed", children: "\u95EE\u9898" }),
		                /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("option", { value: "unverifiable", children: "\u6682\u65E0\u6CD5\u9A8C\u8BC1" })
		              ]
		            }
		          )
		        ] }, scenario.ref)),
		        /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
		          "button",
		          {
		            type: "button",
		            disabled: busy || !props.onSaveDraft,
		            onClick: () => void run(async () => {
		              await props.onSaveDraft?.(notes.trim(), draftResults, collected);
		            }),
		            children: "\u4FDD\u5B58\u9010\u9879\u8BB0\u5F55\uFF08\u53EA\u4FDD\u5B58\u8349\u7A3F\uFF0C\u4E0D\u7B97\u901A\u8FC7\uFF09"
		          }
		        )
		      ] }),
		      /* @__PURE__ */ (0, import_jsx_runtime3.jsx)(
		        "button",
		        {
		          type: "button",
		          disabled: busy || !props.onAccept || !allJudgedPassed || hasFailedScenario || collected.length > 0 || hasUncollectedIssue,
		          onClick: () => void run(async () => {
		            await props.onAccept?.(draftResults);
		          }),
		          children: "\u5168\u90E8\u5FC5\u9A8C\u901A\u8FC7"
		        }
		      )
		    ] }) : /* @__PURE__ */ (0, import_jsx_runtime3.jsxs)("p", { className: "dsh-kb-acceptance-accepted", children: [
		      "\u5DF2\u63A5\u53D7\uFF08\u5019\u9009 ",
		      view.accepted.candidateDigest.slice(0, 12),
		      "\uFF09"
		    ] }),
		    error ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { className: "dsh-kb-acceptance-error", children: error }) : null,
		    ok && !error ? /* @__PURE__ */ (0, import_jsx_runtime3.jsx)("p", { className: "dsh-kb-acceptance-ok", children: "\u5DF2\u8BB0\u5F55" }) : null
		  ] });
		}

		// client/DecisionSummary.tsx
		var import_jsx_runtime4 = require("react/jsx-runtime");
		function DecisionSummary(props) {
		  const { decision } = props;
		  const diagnostic = props.showDiagnostic && decision.diagnostic && decision.diagnostic !== decision.fact ? decision.diagnostic : null;
		  return /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { className: "dsh-kb-decision", role: "note", "aria-label": "\u5F85\u4F60\u51B3\u5B9A", children: [
		    /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("strong", { className: "dsh-kb-decision__title", children: decision.title }),
		    /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("p", { className: "dsh-kb-decision__fact", children: [
		      "\u4E8B\u5B9E\uFF1A",
		      decision.fact
		    ] }),
		    decision.options.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("div", { className: "dsh-kb-decision__options", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("span", { children: "\u73B0\u6709\u9009\u9879\uFF1A" }),
		      /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("ul", { children: decision.options.map((option) => /* @__PURE__ */ (0, import_jsx_runtime4.jsx)("li", { children: option }, option)) })
		    ] }) : null,
		    decision.suggestion ? /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("p", { className: "dsh-kb-decision__suggestion", children: [
		      "\u5EFA\u8BAE\uFF1A",
		      decision.suggestion
		    ] }) : null,
		    /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("p", { className: "dsh-kb-decision__consequence", children: [
		      "\u4E0D\u5904\u7406\u7684\u540E\u679C\uFF1A",
		      decision.consequence
		    ] }),
		    decision.deadline ? /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("p", { className: "dsh-kb-decision__deadline", children: [
		      "\u622A\u6B62\u65F6\u95F4\uFF1A",
		      decision.deadline
		    ] }) : null,
		    diagnostic ? /* @__PURE__ */ (0, import_jsx_runtime4.jsxs)("p", { className: "dsh-kb-decision__diagnostic", children: [
		      "\u8BCA\u65AD\uFF1A",
		      diagnostic
		    ] }) : null
		  ] });
		}

		// client/WorkflowRail.tsx
		var import_jsx_runtime5 = require("react/jsx-runtime");
		function matches(view, query) {
		  const q = query.trim().toLowerCase();
		  if (!q) return true;
		  if (view.chain.title.toLowerCase().includes(q)) return true;
		  return view.tasks.some((item) => item.task.title.toLowerCase().includes(q));
		}
		function WorkflowRail(props) {
		  const sessionIds = useSessionIds();
		  const [sessionToast, setSessionToast] = (0, import_react5.useState)(null);
		  const sessionToastTimer = (0, import_react5.useRef)(null);
		  (0, import_react5.useEffect)(() => () => {
		    if (sessionToastTimer.current !== null) window.clearTimeout(sessionToastTimer.current);
		  }, []);
		  const clearSessionToast = () => {
		    if (sessionToastTimer.current !== null) window.clearTimeout(sessionToastTimer.current);
		    sessionToastTimer.current = null;
		    setSessionToast(null);
		  };
		  const showSessionToast = (message) => {
		    setSessionToast(message);
		    if (sessionToastTimer.current !== null) window.clearTimeout(sessionToastTimer.current);
		    sessionToastTimer.current = window.setTimeout(() => {
		      setSessionToast(null);
		      sessionToastTimer.current = null;
		    }, 3500);
		  };
		  const navigateToSession = (sessionId) => {
		    try {
		      openSession(sessionId);
		      props.onOpenView?.("chat", sessionId);
		      clearSessionToast();
		      window.setTimeout(() => {
		        try {
		          props.onOpenView?.("chat", sessionId);
		        } catch {
		        }
		      }, 500);
		    } catch {
		      showSessionToast("\u6253\u5F00\u4F1A\u8BDD\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5");
		    }
		  };
		  const openChainSession = (ownerSessionId) => {
		    if (!sessionIds.has(ownerSessionId)) {
		      showSessionToast("\u6CA1\u6709\u53EF\u76F4\u63A5\u6253\u5F00\u7684\u4E3B Agent \u4F1A\u8BDD ID");
		      return;
		    }
		    navigateToSession(ownerSessionId);
		  };
		  const searching = props.query.trim().length > 0;
		  const visible = props.chains.filter((view) => matches(view, props.query));
		  const [renamingChainId, setRenamingChainId] = (0, import_react5.useState)(null);
		  const renamingChain = renamingChainId ? props.chains.find((v) => v.chain.id === renamingChainId)?.chain : void 0;
		  const [deletingChainId, setDeletingChainId] = (0, import_react5.useState)(null);
		  const [deleteError, setDeleteError] = (0, import_react5.useState)(null);
		  const [reopeningChainId, setReopeningChainId] = (0, import_react5.useState)(null);
		  const [reopenReason, setReopenReason] = (0, import_react5.useState)("");
		  const [reopenError, setReopenError] = (0, import_react5.useState)(null);
		  const [reopenBusy, setReopenBusy] = (0, import_react5.useState)(false);
		  const [reopenOk, setReopenOk] = (0, import_react5.useState)(false);
		  const reopeningView = reopeningChainId ? props.chains.find((v) => v.chain.id === reopeningChainId) : void 0;
		  const closeReopen = () => {
		    setReopeningChainId(null);
		    setReopenReason("");
		    setReopenError(null);
		    setReopenOk(false);
		  };
		  const confirmReopen = async () => {
		    if (!reopeningChainId) return;
		    if (!reopenReason.trim()) {
		      setReopenError("\u8BF7\u586B\u5199\u6062\u590D\u7406\u7531\uFF08\u5FC5\u586B\uFF0C\u7528\u4E8E\u5BA1\u8BA1\u7559\u75D5\uFF09");
		      return;
		    }
		    setReopenError(null);
		    setReopenBusy(true);
		    try {
		      await props.onReopenChain?.(reopeningChainId, reopenReason.trim());
		      setReopenOk(true);
		      window.setTimeout(() => closeReopen(), 800);
		    } catch (err) {
		      setReopenError("\u6062\u590D\u5931\u8D25\uFF1A" + String(err));
		    } finally {
		      setReopenBusy(false);
		    }
		  };
		  const deletingView = deletingChainId ? props.chains.find((v) => v.chain.id === deletingChainId) : void 0;
		  const confirmDelete = async () => {
		    if (!deletingChainId) return;
		    setDeleteError(null);
		    try {
		      await props.onDeleteChain?.(deletingChainId);
		      setDeletingChainId(null);
		    } catch (err) {
		      setDeleteError(String(err));
		    }
		  };
		  return /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { className: "dsh-kb-rail", children: [
		    /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-filters", role: "group", "aria-label": "\u6309\u94FE\u8DEF\u72B6\u6001\u7B5B\u9009", children: CHAIN_FILTERS.map((f) => {
		      const active = props.statusFilter.has(f);
		      return /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
		        "button",
		        {
		          type: "button",
		          className: `dsh-kb-filter${active ? " dsh-kb-filter--active" : ""}`,
		          "aria-pressed": active,
		          onClick: () => props.onToggleFilter(f),
		          children: CHAIN_FILTER_LABEL[f]
		        },
		        f
		      );
		    }) }),
		    /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-rail__list", role: "list", "aria-label": "\u4EFB\u52A1\u94FE\u8DEF", children: visible.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-empty", role: "status", children: searching ? "\u65E0\u5339\u914D\u94FE\u8DEF" : "\u6682\u65E0\u770B\u677F\u4EFB\u52A1\uFF0C\u8F93\u5165 /plan: \u5F00\u542F\u65B0\u94FE\u8DEF" }) : visible.map((view) => {
		      const matched = searching ? view.tasks.filter((item) => item.task.title.toLowerCase().includes(props.query.trim().toLowerCase())) : view.tasks;
		      const expanded = searching || !props.collapsedChainIds.has(view.chain.id);
		      const done = view.tasks.filter((item) => item.task.status === "done" || item.task.status === "archived").length;
		      const blocked = view.tasks.some((item) => item.task.status === "blocked" || item.task.status === "failed" || item.task.status === "interrupted");
		      const systemManaged = view.attention === "system" && (view.chain.status === "blocked" || view.chain.status === "awaiting-merge-confirm" || view.chain.status !== "completed" && view.chain.status !== "aborted" && blocked);
		      const humanDecision = view.attention === "human-decision";
		      const summary = view.blockedSummary ?? (blocked ? view.attention === "paused" ? "\u5DF2\u6682\u505C" : systemManaged ? "\u7CFB\u7EDF\u5904\u7406\u4E2D" : "\u94FE\u8DEF\u53D7\u963B" : `${done}/${view.tasks.length}`);
		      const chainId = view.chain.id;
		      const writable = view.chain.executionContractVersion === 2;
		      const saveDraft = props.onSaveAcceptanceDraft;
		      const submitIssues = props.onSubmitAcceptanceIssues;
		      const acceptDelivery = props.onAcceptDelivery;
		      const acceptance = view.acceptance;
		      return /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("section", { className: `dsh-kb-chain dsh-kb-chain--${view.chain.status}`, children: [
		        /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)(
		          "div",
		          {
		            role: "button",
		            tabIndex: 0,
		            className: "dsh-kb-chain__title",
		            "aria-expanded": expanded,
		            onClick: () => props.onToggleChain(view.chain.id),
		            onKeyDown: (e) => {
		              if (e.key === "Enter" || e.key === " ") {
		                e.preventDefault();
		                props.onToggleChain(view.chain.id);
		              }
		            },
		            children: [
		              /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { className: "dsh-kb-chain__chevron", "aria-hidden": "true" }),
		              /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { className: "dsh-kb-chain__name", children: view.chain.title }),
		              !writable && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { className: "dsh-kb-chain__status", children: "\u5386\u53F2\u53EA\u8BFB" }),
		              /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("span", { className: "dsh-kb-chain__meta", children: [
		                done,
		                "/",
		                view.tasks.length
		              ] }),
		              view.progressLabel !== "\u8FDB\u884C\u4E2D" && view.progressLabel !== "\u89C4\u5212\u4E2D" ? /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { className: "dsh-kb-chain__status", children: view.progressLabel }) : null,
		              /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
		                "button",
		                {
		                  type: "button",
		                  className: "dsh-kb-chain__session",
		                  "aria-label": "\u4F1A\u8BDD",
		                  title: sessionIds.has(view.chain.ownerSessionId) ? "\u6253\u5F00\u9700\u6C42\u6F84\u6E05\u4E3B Agent \u4F1A\u8BDD" : "\u8BE5\u94FE\u6CA1\u6709\u53EF\u76F4\u63A5\u6253\u5F00\u7684\u4E3B Agent \u4F1A\u8BDD ID",
		                  onClick: (event) => {
		                    event.stopPropagation();
		                    openChainSession(view.chain.ownerSessionId);
		                  },
		                  onKeyDown: (event) => {
		                    event.stopPropagation();
		                  },
		                  children: "\u4F1A\u8BDD"
		                }
		              ),
		              writable && props.onDeleteChain && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
		                "button",
		                {
		                  type: "button",
		                  className: "dsh-kb-chain__delete",
		                  "aria-label": "\u5220\u9664\u9700\u6C42",
		                  title: "\u5220\u9664\u9700\u6C42\uFF08\u6574\u94FE\u786C\u5220\u9664\uFF0C\u4E0D\u53EF\u6062\u590D\uFF09",
		                  onClick: (e) => {
		                    e.stopPropagation();
		                    setDeleteError(null);
		                    setDeletingChainId(view.chain.id);
		                  },
		                  onKeyDown: (e) => {
		                    e.stopPropagation();
		                  },
		                  children: /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("svg", { viewBox: "0 0 16 16", width: "12", height: "12", "aria-hidden": "true", children: [
		                    /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("path", { d: "M2.5 4h11M6.5 4V2.5h3V4M4 4l.7 9.5h6.6L12 4", fill: "none", stroke: "currentColor", strokeWidth: "1.3", strokeLinecap: "round", strokeLinejoin: "round" }),
		                    /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("path", { d: "M6.6 6.5v4.5M9.4 6.5v4.5", stroke: "currentColor", strokeWidth: "1.3", strokeLinecap: "round" })
		                  ] })
		                }
		              ),
		              writable && props.onRenameChain && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
		                "button",
		                {
		                  type: "button",
		                  className: "dsh-kb-chain__rename",
		                  "aria-label": "\u6539\u94FE\u6807\u9898",
		                  title: "\u4FEE\u6539\u94FE\u8DEF\u6807\u9898",
		                  onClick: (e) => {
		                    e.stopPropagation();
		                    setRenamingChainId(view.chain.id);
		                  },
		                  onKeyDown: (e) => {
		                    e.stopPropagation();
		                  },
		                  children: "\u270E"
		                }
		              ),
		              writable && props.onReopenChain && view.chain.status === "blocked" && (humanDecision || view.attention === "unknown" || view.attention === "paused") && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
		                "button",
		                {
		                  type: "button",
		                  className: "dsh-kb-chain__reopen",
		                  "aria-label": "\u4EBA\u5DE5\u6062\u590D\u94FE\u8DEF",
		                  title: "\u6309\u4F60\u7684\u51B3\u5B9A\u6062\u590D\u94FE\u8DEF\u5E76\u4EA4\u7531\u7F16\u6392\u5668\u63A8\u8FDB",
		                  onClick: (e) => {
		                    e.stopPropagation();
		                    setReopenError(null);
		                    setReopenReason("");
		                    setReopeningChainId(view.chain.id);
		                  },
		                  onKeyDown: (e) => {
		                    e.stopPropagation();
		                  },
		                  children: "\u6062\u590D"
		                }
		              )
		            ]
		          }
		        ),
		        (blocked || view.blockedSummary) && !systemManaged && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-chain__warning", title: summary, children: summary }),
		        systemManaged && view.chain.status !== "awaiting-merge-confirm" && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-chain__note", title: summary, children: summary && summary !== "\u7CFB\u7EDF\u5904\u7406\u4E2D" ? `\u7CFB\u7EDF\u5904\u7406\u4E2D\uFF1A${summary}` : "\u7CFB\u7EDF\u5904\u7406\u4E2D" }),
		        !systemManaged && /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { className: "dsh-kb-chain__note", "aria-label": "\u5F53\u524D\u7B49\u5F85\u4E0E\u4E0B\u4E00\u6B65", title: view.waiting.waitingFor, children: [
		          "\u5F53\u524D\u7B49\u5F85\uFF1A",
		          view.waiting.waitingFor,
		          " \xB7 \u4E0B\u4E00\u6B65\uFF1A",
		          view.waiting.nextStep,
		          view.waiting.risk ? ` \xB7 \u98CE\u9669\uFF1A${view.waiting.risk}` : ""
		        ] }),
		        view.decision ? /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(DecisionSummary, { decision: view.decision }) : null,
		        view.closeoutStatus && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
		          "div",
		          {
		            className: view.chain.status === "completed" ? "dsh-kb-chain__status dsh-kb-chain__status--done" : "dsh-kb-chain__status",
		            role: "status",
		            children: view.closeoutStatus
		          }
		        ),
		        view.mergeWarnings.map((warning) => /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-chain__warning", role: "status", children: warning }, warning)),
		        view.closeoutNotices.map((notice) => /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-chain__note", role: "status", children: notice }, notice)),
		        view.audit && !view.audit.confirmed && view.audit.resolved && /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { className: "dsh-kb-chain__note", role: "status", children: [
		          "\u5BA1\u8BA1\u590D\u6838\u901A\u8FC7\uFF1A\u5386\u53F2 ",
		          view.audit.evidenceCount,
		          " \u6761\u53D1\u73B0\u5DF2\u5728\u6536\u5C3E\u5BA1\u8BA1\u4E2D\u95ED\u73AF"
		        ] }),
		        view.audit && !view.audit.confirmed && !view.audit.resolved && /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { className: "dsh-kb-chain__warning dsh-kb-chain__audit", children: [
		          /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("span", { children: [
		            "\u26A0 \u5BA1\u8BA1\u53D1\u73B0 ",
		            view.audit.evidenceCount,
		            " \u6761\u5F85\u5904\u7406\u95EE\u9898\uFF1A"
		          ] }),
		          view.audit.evidence.map((evidence, index) => /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { children: [
		            evidence.source,
		            "\uFF1A",
		            evidence.detail,
		            evidence.paths.length > 0 ? `\uFF08${evidence.paths.join("\u3001")}\uFF09` : ""
		          ] }, `${evidence.source}-${index}`)),
		          writable && props.onConfirmAudit && view.audit.evidence.every((evidence) => evidence.source === "main-session-scan" || evidence.source === "artifact-reconciliation") && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("button", { type: "button", className: "dsh-kb-audit-confirm", onClick: () => props.onConfirmAudit?.(view.chain.id), children: "\u786E\u8BA4\u4EA7\u7269\u5F52\u5C5E" })
		        ] }),
		        expanded && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("ol", { className: "dsh-kb-nodes", children: (matched.length > 0 ? matched : view.tasks).map((item) => /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("li", { className: `dsh-kb-node dsh-kb-node--${item.lineState}`, children: /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(BoardCard, { view: item, onOpen: props.onOpenTask, onOpenView: props.onOpenView }) }, item.task.id)) }),
		        acceptance && acceptance.scenarios.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
		          AcceptancePanel,
		          {
		            view: acceptance,
		            onSaveDraft: saveDraft ? async (notes, results, issues) => {
		              await saveDraft(chainId, acceptance.round, acceptance.candidateDigest, notes, results, issues);
		            } : void 0,
		            onSubmitIssues: submitIssues ? async (issues) => {
		              await submitIssues(chainId, acceptance.round, acceptance.candidateDigest, issues);
		            } : void 0,
		            onAccept: acceptDelivery ? async (results) => {
		              await acceptDelivery(chainId, acceptance.round, acceptance.candidateDigest, results);
		            } : void 0
		          }
		        )
		      ] }, view.chain.id);
		    }) }),
		    sessionToast && /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { className: "dsh-kb-toast", role: "status", "aria-live": "polite", "aria-atomic": "true", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("span", { children: sessionToast }),
		      /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("button", { type: "button", "aria-label": "\u5173\u95ED\u901A\u77E5", onClick: clearSessionToast, children: "\xD7" })
		    ] }),
		    renamingChain && props.onRenameChain && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
		      RenameModal,
		      {
		        title: "\u6539\u94FE\u6807\u9898",
		        initialValue: renamingChain.title,
		        onSave: (title) => {
		          props.onRenameChain?.(renamingChain.id, title);
		          setRenamingChainId(null);
		        },
		        onCancel: () => setRenamingChainId(null)
		      }
		    ),
		    reopeningView && props.onReopenChain && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-rename-overlay", onClick: (e) => {
		      e.stopPropagation();
		      closeReopen();
		    }, children: /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)(
		      "div",
		      {
		        className: "dsh-kb-rename-modal",
		        role: "dialog",
		        "aria-modal": "true",
		        "aria-label": "\u4EBA\u5DE5\u6062\u590D\u94FE\u8DEF",
		        onClick: (e) => e.stopPropagation(),
		        children: [
		          /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-rename-modal__label", children: "\u4EBA\u5DE5\u6062\u590D\u94FE\u8DEF" }),
		          /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { className: "dsh-kb-delete-modal__text", children: [
		            "\u5C06\u300C",
		            reopeningView.chain.title || "\u672A\u547D\u540D\u9700\u6C42",
		            "\u300D\u4ECE blocked \u6062\u590D\u4E3A executing\uFF0C\u7F16\u6392\u5668\u7EE7\u7EED\u63A8\u8FDB\u540E\u7EED\u9636\u6BB5\u3002"
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime5.jsx)(
		            "input",
		            {
		              className: "dsh-kb-comment-input",
		              "aria-label": "\u6062\u590D\u7406\u7531",
		              placeholder: "\u6062\u590D\u7406\u7531\uFF08\u5FC5\u586B\uFF09",
		              autoFocus: true,
		              value: reopenReason,
		              onChange: (e) => {
		                setReopenReason(e.target.value);
		                if (reopenError) setReopenError(null);
		              },
		              onKeyDown: (e) => {
		                if (e.key === "Enter") void confirmReopen();
		              }
		            }
		          ),
		          /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-rename-modal__hint", children: "\u6062\u590D\u7406\u7531\u5FC5\u586B\uFF08\u5BA1\u8BA1\u7559\u75D5\uFF09\uFF1B\u586B\u5199\u540E\u70B9\u300C\u786E\u8BA4\u6062\u590D\u300D\u3002" }),
		          reopenError && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-delete-modal__error", role: "alert", children: reopenError }),
		          reopenOk && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-rename-modal__success", role: "status", children: "\u2713 \u5DF2\u6062\u590D\uFF0C\u7F16\u6392\u5668\u5C06\u7EE7\u7EED\u63A8\u8FDB\u540E\u7EED\u9636\u6BB5" }),
		          /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { className: "dsh-kb-rename-modal__actions", children: [
		            /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("button", { type: "button", className: "dsh-kb-rename-cancel", disabled: reopenBusy, onClick: closeReopen, children: "\u53D6\u6D88" }),
		            /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("button", { type: "button", className: "dsh-kb-rename-save", disabled: reopenBusy || reopenOk, onClick: () => void confirmReopen(), children: reopenOk ? "\u5DF2\u6062\u590D" : reopenBusy ? "\u6062\u590D\u4E2D\u2026" : "\u786E\u8BA4\u6062\u590D" })
		          ] })
		        ]
		      }
		    ) }),
		    deletingView && props.onDeleteChain && /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-rename-overlay", onClick: (e) => {
		      e.stopPropagation();
		      setDeletingChainId(null);
		    }, children: /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)(
		      "div",
		      {
		        className: "dsh-kb-rename-modal",
		        role: "dialog",
		        "aria-modal": "true",
		        "aria-label": "\u5220\u9664\u9700\u6C42",
		        onClick: (e) => e.stopPropagation(),
		        children: [
		          /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("div", { className: "dsh-kb-rename-modal__label", children: "\u5220\u9664\u9700\u6C42" }),
		          /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { className: "dsh-kb-delete-modal__text", children: [
		            "\u5C06\u6C38\u4E45\u5220\u9664\u300C",
		            deletingView.chain.title || "\u672A\u547D\u540D\u9700\u6C42",
		            "\u300D\u53CA\u5176\u4E0B ",
		            deletingView.tasks.length,
		            " \u5F20\u89D2\u8272\u5361\uFF0C\u4E0D\u53EF\u6062\u590D\u3002\u786E\u8BA4\u5220\u9664\uFF1F"
		          ] }),
		          deleteError && /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { className: "dsh-kb-delete-modal__error", role: "alert", children: [
		            "\u5220\u9664\u5931\u8D25\uFF1A",
		            deleteError
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime5.jsxs)("div", { className: "dsh-kb-rename-modal__actions", children: [
		            /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("button", { type: "button", className: "dsh-kb-rename-cancel", onClick: () => setDeletingChainId(null), children: "\u53D6\u6D88" }),
		            /* @__PURE__ */ (0, import_jsx_runtime5.jsx)("button", { type: "button", className: "dsh-kb-delete-confirm", onClick: () => void confirmDelete(), children: "\u5220\u9664" })
		          ] })
		        ]
		      }
		    ) })
		  ] });
		}

		// client/TaskDrawer.tsx
		var import_react6 = require("react");

		// client/timeline-model.ts
		var EXCEPTION_KINDS = /* @__PURE__ */ new Set([
		  "task/blocked",
		  "task/failed",
		  "task/gate-failed",
		  "task/gate-skipped",
		  "review/failed",
		  "review/gave-up",
		  "chain/audit-warning",
		  "runtime/interrupted",
		  "runtime/retry-cancelled"
		]);
		var STATUS_OF = {
		  "chain/created": "neutral",
		  "chain/executing": "running",
		  "chain/merge-requested": "running",
		  "chain/merge-confirmed": "neutral",
		  "chain/closeout-stage": "neutral",
		  "chain/completed": "success",
		  "chain/blocked": "exception",
		  "chain/root-task-set": "neutral",
		  "chain/audit-warning": "exception",
		  "chain/audit-confirmed": "neutral",
		  "chain/title-updated": "neutral",
		  "chain/im-delivery-failed": "exception",
		  // IM 投递失败留痕（非状态转换注记）
		  "chain/reopened": "running",
		  // 人工恢复（blocked → executing）
		  "acceptance/requested": "running",
		  // 等待人工验收（链进入待验收状态）
		  "acceptance/draft-saved": "neutral",
		  // 讨论/问题草稿：不推进状态
		  "acceptance/submitted": "exception",
		  // 显式提交问题批次：进入返工轮
		  "acceptance/passed": "success",
		  // 人工验收通过：放行 W3
		  "acceptance/batch-closed": "neutral",
		  "acceptance/confirmation-granted": "neutral",
		  // 返工轮被再次接受：上一轮问题批次关闭
		  "acceptance/failed": "exception",
		  // 人工验收失败批次
		  "review/waived": "success",
		  // 人工评审豁免（放行）
		  "spec-card/created": "neutral",
		  "spec-card/edited": "neutral",
		  "spec-card/approved": "success",
		  "spec-card/tdd-plan-amended": "neutral",
		  "task/created": "neutral",
		  "task/claimed": "running",
		  "task/session-created": "neutral",
		  "task/session-rotated": "neutral",
		  "task/heartbeat": "running",
		  "task/commented": "neutral",
		  "task/completed": "success",
		  "task/completion-rejected": "exception",
		  "task/tdd-order-unproven": "exception",
		  "task/tdd-order-assessed": "neutral",
		  "task/blocked": "exception",
		  "task/blocked-completion-input": "neutral",
		  "task/unblocked": "neutral",
		  "task/archived": "neutral",
		  "task/failed": "exception",
		  "task/gate-passed": "success",
		  // P1 实测闸
		  "task/gate-failed": "exception",
		  "task/gate-skipped": "exception",
		  // PR1 互证警报：闸本该跑却没跑
		  "task/checklist-validated": "neutral",
		  // tasks.md 校验来源留痕（local/cli）
		  "task/renamed": "neutral",
		  "review/passed": "success",
		  "review/failed": "exception",
		  "review/gave-up": "exception",
		  "review/evidence-check": "neutral",
		  // PR2 证据核验汇总（differs 详情在 summary，事件本体中立）
		  "contract/policy-approved": "neutral",
		  "contract/policy-delta-approved": "neutral",
		  "contract/plan-proposed": "neutral",
		  "contract/plan-adopted": "neutral",
		  "contract/revision-requested": "neutral",
		  "contract/revision-approved": "neutral",
		  "contract/run-requested": "neutral",
		  "contract/run-checkpoint": "neutral",
		  "contract/run-recorded": "neutral",
		  "contract/run-reconciled": "neutral",
		  "contract/run-assessed": "neutral",
		  "contract/docs-verified": "neutral",
		  "contract/failure-correction-approved": "neutral",
		  "contract/failure-ledger-recorded": "neutral",
		  "contract/publication-checkpoint": "neutral",
		  "contract/technical-recovery-recorded": "neutral",
		  "contract/recovery-checkpoint": "neutral",
		  "contract/review-recorded": "neutral",
		  "contract/publication-recorded": "neutral",
		  "runtime/adopted": "neutral",
		  "runtime/delivery-anchor-bound": "neutral",
		  "runtime/round-opened": "running",
		  "runtime/phase-card-created": "neutral",
		  "runtime/attempt-reserved": "neutral",
		  "runtime/attempt-started": "running",
		  "runtime/attempt-ended": "neutral",
		  "runtime/retry-scheduled": "running",
		  "runtime/retry-cancelled": "exception",
		  "runtime/interrupted": "exception",
		  "runtime/continue-requested": "neutral",
		  "runtime/tool-used": "neutral",
		  "runtime/tool-result": "neutral",
		  "runtime/tool-finalized": "neutral",
		  "runtime/launch-prepared": "neutral",
		  "runtime/launch-observed": "neutral",
		  "runtime/quality-extension-granted": "neutral",
		  "runtime/quality-run-bound": "neutral",
		  "runtime/dt-recheck-run-bound": "neutral",
		  "runtime/rework-bound": "neutral",
		  "runtime/completion-intent": "neutral",
		  "runtime/finalization-pending": "neutral",
		  "runtime/finalization-settled": "neutral",
		  "runtime/policy-upgraded": "neutral"
		};
		function timelineStatusOf(kind) {
		  return STATUS_OF[kind] ?? "neutral";
		}
		var KIND_LABEL = {
		  "chain/created": "\u94FE\u8DEF\u521B\u5EFA",
		  "chain/executing": "\u94FE\u8DEF\u5F00\u59CB\u6267\u884C",
		  "chain/merge-requested": "\u8BF7\u6C42\u5408\u5165",
		  "chain/merge-confirmed": "\u4EBA\u5DE5\u786E\u8BA4\u5408\u5165",
		  "chain/closeout-stage": "\u81EA\u52A8\u6536\u5C3E\u8FDB\u5EA6",
		  "chain/completed": "\u94FE\u8DEF\u5B8C\u6210",
		  "chain/blocked": "\u94FE\u8DEF\u963B\u585E",
		  "chain/root-task-set": "\u8BBE\u4E3A\u6839\u4EFB\u52A1",
		  "chain/audit-warning": "\u8D8A\u6743\u8B66\u544A",
		  "chain/audit-confirmed": "\u8D8A\u6743\u5DF2\u786E\u8BA4",
		  "chain/title-updated": "\u94FE\u8DEF\u6539\u540D",
		  "chain/im-delivery-failed": "IM \u6295\u9012\u5931\u8D25",
		  "chain/reopened": "\u4EBA\u5DE5\u6062\u590D\u94FE\u8DEF",
		  "acceptance/requested": "\u7B49\u5F85\u4EBA\u5DE5\u9A8C\u6536",
		  "acceptance/draft-saved": "\u4FDD\u5B58\u9A8C\u6536\u8349\u7A3F",
		  "acceptance/submitted": "\u63D0\u4EA4\u9A8C\u6536\u95EE\u9898",
		  "acceptance/passed": "\u4EBA\u5DE5\u9A8C\u6536\u901A\u8FC7",
		  "acceptance/batch-closed": "\u95EE\u9898\u6279\u6B21\u5DF2\u5173\u95ED",
		  "acceptance/confirmation-granted": "\u4EBA\u5DE5\u9A8C\u6536\u786E\u8BA4\u5DF2\u7B7E\u53D1",
		  "acceptance/failed": "\u4EBA\u5DE5\u9A8C\u6536\u5931\u8D25",
		  "spec-card/created": "\u89C4\u683C\u5361\u521B\u5EFA",
		  "spec-card/edited": "\u89C4\u683C\u5361\u7F16\u8F91",
		  "spec-card/approved": "\u89C4\u683C\u5361\u6279\u51C6",
		  "spec-card/tdd-plan-amended": "TDD \u8BA1\u5212\u4FEE\u8BA2",
		  "task/created": "\u4EFB\u52A1\u521B\u5EFA",
		  "task/claimed": "\u4EFB\u52A1\u8BA4\u9886",
		  "task/session-created": "\u4F1A\u8BDD\u521B\u5EFA",
		  "task/session-rotated": "\u4F1A\u8BDD\u8F6E\u6362",
		  "task/heartbeat": "\u4EFB\u52A1\u5FC3\u8DF3",
		  "task/commented": "\u8BC4\u8BBA",
		  "task/completed": "\u4EFB\u52A1\u5B8C\u6210",
		  "task/completion-rejected": "\u63D0\u4EA4\u88AB\u9000\u56DE\uFF08\u53EF\u4FEE\u6B63\uFF09",
		  "task/tdd-order-unproven": "TDD \u987A\u5E8F\u672A\u8BC1\u5B9E\uFF08\u4EA4 DT \u6838\u67E5\uFF09",
		  "task/tdd-order-assessed": "TDD \u987A\u5E8F\u6838\u67E5\u8BB0\u5F55",
		  "task/blocked": "\u4EFB\u52A1\u963B\u585E",
		  "task/blocked-completion-input": "\u963B\u585E\u5361\u7247\u8865\u8BB0\u4EA4\u4ED8",
		  "task/unblocked": "\u89E3\u9664\u963B\u585E",
		  "task/archived": "\u4EFB\u52A1\u5F52\u6863",
		  "task/failed": "\u4EFB\u52A1\u5931\u8D25",
		  "task/gate-passed": "\u5B9E\u6D4B\u95F8\u901A\u8FC7",
		  // P1 实测闸
		  "task/gate-failed": "\u5B9E\u6D4B\u95F8\u5931\u8D25",
		  "task/gate-skipped": "\u5B9E\u6D4B\u95F8\u8DF3\u8FC7\uFF08\u58F0\u660E\uFF09",
		  "task/checklist-validated": "tasks.md \u6821\u9A8C\u901A\u8FC7",
		  "task/renamed": "\u4EFB\u52A1\u6539\u540D",
		  "review/passed": "\u8BC4\u5BA1\u901A\u8FC7",
		  "review/failed": "\u8BC4\u5BA1\u9A73\u56DE",
		  "review/gave-up": "\u8BC4\u5BA1\u8D85\u9650\u653E\u5F03",
		  "review/waived": "\u8BC4\u5BA1\u8C41\u514D",
		  "review/evidence-check": "\u8BC1\u636E\u6838\u9A8C\uFF08\u91CD\u653E\uFF09",
		  "contract/policy-approved": "\u5408\u540C\u7B56\u7565\u6279\u51C6",
		  "contract/policy-delta-approved": "\u7B56\u7565\u8865\u5145\u786E\u8BA4",
		  "contract/plan-proposed": "\u5408\u540C\u8BA1\u5212\u5019\u9009",
		  "contract/plan-adopted": "\u5408\u540C\u8BA1\u5212\u91C7\u7EB3",
		  "contract/revision-requested": "\u5408\u540C\u4FEE\u8BA2\u7533\u8BF7",
		  "contract/revision-approved": "\u5408\u540C\u4FEE\u8BA2\u6279\u51C6",
		  "contract/run-requested": "\u5408\u540C\u8FD0\u884C\u8BF7\u6C42",
		  "contract/run-checkpoint": "\u5408\u540C\u8FD0\u884C\u68C0\u67E5\u70B9",
		  "contract/run-recorded": "\u5408\u540C\u8FD0\u884C\u8BB0\u5F55",
		  "contract/run-reconciled": "\u5408\u540C\u8FD0\u884C\u8865\u8D26",
		  "contract/run-assessed": "\u5408\u540C\u8FD0\u884C\u8BC4\u4F30",
		  "contract/docs-verified": "\u6587\u6863\u9879\u7CFB\u7EDF\u6838\u5BF9",
		  "contract/failure-correction-approved": "\u5931\u8D25\u7EA0\u6B63\u6279\u51C6",
		  "contract/failure-ledger-recorded": "\u5931\u8D25\u8D26\u672C\u8BB0\u5F55",
		  "contract/publication-checkpoint": "\u53D1\u5E03\u68C0\u67E5\u70B9",
		  "contract/technical-recovery-recorded": "\u6280\u672F\u6062\u590D\u8BB0\u5F55",
		  "contract/recovery-checkpoint": "\u6062\u590D\u68C0\u67E5\u70B9",
		  "contract/review-recorded": "\u5408\u540C\u8BC4\u5BA1\u8BB0\u5F55",
		  "contract/publication-recorded": "\u53D1\u5E03\u7ED3\u679C\u8BB0\u5F55",
		  "runtime/adopted": "\u8FD0\u884C\u534F\u8BAE\u542F\u7528",
		  "runtime/delivery-anchor-bound": "D \u4EA4\u4ED8\u5DE5\u4F5C\u6811\u5DF2\u7ED1\u5B9A",
		  "runtime/round-opened": "\u6267\u884C\u8F6E\u6B21\u6253\u5F00",
		  "runtime/phase-card-created": "\u9636\u6BB5\u4EFB\u52A1\u83B7\u51C6\u521B\u5EFA",
		  "runtime/attempt-reserved": "\u6267\u884C\u9884\u7EA6",
		  "runtime/attempt-started": "\u6267\u884C\u5F00\u59CB",
		  "runtime/attempt-ended": "\u6267\u884C\u7ED3\u675F",
		  "runtime/retry-scheduled": "\u4E34\u65F6\u6545\u969C\u91CD\u8BD5\u5DF2\u6392\u671F",
		  "runtime/retry-cancelled": "\u91CD\u8BD5\u5DF2\u53D6\u6D88",
		  "runtime/interrupted": "\u6267\u884C\u4E2D\u65AD",
		  "runtime/continue-requested": "\u6536\u5230\u7EE7\u7EED\u8BF7\u6C42",
		  "runtime/tool-used": "\u5DE5\u5177\u8C03\u7528\u5360\u989D",
		  "runtime/tool-result": "\u5DE5\u5177\u6267\u884C\u7ED3\u679C",
		  "runtime/tool-finalized": "\u5DE5\u5177\u7ED3\u679C\u5DF2\u7ED3\u7B97",
		  "runtime/launch-prepared": "\u7EE7\u7EED\u6D88\u606F\u5DF2\u51C6\u5907",
		  "runtime/launch-observed": "\u7EE7\u7EED\u6D88\u606F\u6295\u9012\u72B6\u6001",
		  "runtime/quality-extension-granted": "\u8D28\u91CF\u7EED\u8DD1\u7A97\u53E3\u5DF2\u6388\u6743",
		  "runtime/quality-run-bound": "\u9A8C\u8BC1\u8FD0\u884C\u7ED1\u5B9A\u9884\u7B97",
		  "runtime/dt-recheck-run-bound": "\u590D\u9A8C\u8FD0\u884C\u5DF2\u7ED1\u5B9A",
		  "runtime/rework-bound": "\u8FD4\u5DE5\u7ED1\u5B9A\u8D28\u91CF\u7A97\u53E3",
		  "runtime/completion-intent": "\u4EA4\u4ED8\u610F\u56FE\u5DF2\u8BB0\u5F55",
		  "runtime/finalization-pending": "\u673A\u68B0\u6536\u5C3E\u5F85\u5904\u7406",
		  "runtime/finalization-settled": "\u673A\u68B0\u6536\u5C3E\u5DF2\u7ED3\u7B97",
		  "runtime/policy-upgraded": "\u8FD0\u884C\u9884\u7B97\u7B56\u7565\u5347\u7EA7"
		};
		var AUTHOR_NAME = {
		  v: "orchestrator",
		  p: "planner",
		  w: "wiki-bridge",
		  d: "fullstack-dev",
		  pt: "plan-review",
		  dt: "impl-review",
		  system: "\u7CFB\u7EDF",
		  human: "\u4F60"
		};
		function eventLabelOf(kind) {
		  return KIND_LABEL[kind] ?? kind;
		}
		function isExceptionEvent(e) {
		  if (EXCEPTION_KINDS.has(e.kind)) return true;
		  return e.kind === "runtime/attempt-ended" && e.payload["outcome"] === "failure" || e.kind === "runtime/tool-result" && e.payload["outcome"] === "failure" || e.kind === "runtime/launch-observed" && e.payload["status"] === "rejected" || e.kind === "runtime/finalization-settled" && e.payload["result"] === "failed";
		}
		function authorNameOf(author) {
		  return AUTHOR_NAME[author] ?? author;
		}
		function asRecord(value) {
		  return typeof value === "object" && value !== null ? value : {};
		}
		function strField(rec, key) {
		  const v = rec[key];
		  return typeof v === "string" ? v : "";
		}
		function truncate(text2, max = 120) {
		  return text2.length <= max ? text2 : `${text2.slice(0, max)}\u2026`;
		}
		var MERGE_DONE_PREFIX = "[merge-done]";
		var MERGE_FAILED_PREFIX = "[merge-failed]";
		var MERGE_SKIP_PREFIX = "[merge-skip]";
		var MERGE_CLEANUP_FAILED_PREFIX = "[merge-cleanup-failed]";
		var FF_CONFLICT_PREFIX = "[ff-conflict]";
		function mergeCommentView(body) {
		  const views = [
		    [MERGE_DONE_PREFIX, "\u5408\u5165\u5B8C\u6210", "success", false],
		    [MERGE_FAILED_PREFIX, "\u5408\u5165\u5931\u8D25", "exception", true],
		    [MERGE_SKIP_PREFIX, "\u5408\u5165\u8DF3\u8FC7", "neutral", false],
		    [MERGE_CLEANUP_FAILED_PREFIX, "\u5408\u5165\u6E05\u7406\u5931\u8D25", "exception", true],
		    [FF_CONFLICT_PREFIX, "\u4E3B\u5DE5\u4F5C\u533A\u5FEB\u8FDB\u51B2\u7A81", "exception", true]
		  ];
		  const hit = views.find(([prefix]) => body.startsWith(prefix));
		  if (!hit) return null;
		  return { label: hit[1], status: hit[2], exception: hit[3], summary: truncate(body.slice(hit[0].length).trim()) };
		}
		function timelineEventsFor(events, task) {
		  const own = events.filter((e) => e.taskId === task.id);
		  if (task.assignee !== "d" || task.mode !== "execute") return own;
		  const chainLevel = events.filter((e) => e.taskId === null && e.chainId === task.chainId && e.kind.startsWith("chain/"));
		  return [...own, ...chainLevel].toSorted((a, b) => a.seq - b.seq);
		}
		function eventSummary(e) {
		  const payload = asRecord(e.payload);
		  switch (e.kind) {
		    case "task/completed": {
		      const summary = truncate(strField(payload, "summary"));
		      return summary;
		    }
		    case "task/blocked":
		    case "task/failed":
		    case "chain/merge-confirmed":
		      return truncate(strField(payload, "reason"));
		    case "task/gate-passed":
		    case "task/gate-failed":
		      return truncate(strField(payload, "detail"));
		    case "task/gate-skipped":
		      return truncate(strField(payload, "reason"));
		    case "task/commented":
		      return truncate(strField(payload, "body"));
		    case "task/renamed":
		    case "chain/title-updated": {
		      const from = strField(payload, "from");
		      const to = strField(payload, "to");
		      return from || to ? `${from} \u2192 ${to}` : "";
		    }
		    case "review/passed":
		    case "review/failed":
		    case "review/gave-up": {
		      const evidence = asRecord(payload["evidence"]);
		      const verdict = strField(evidence, "verdict") || strField(payload, "verdict");
		      const issues = Array.isArray(evidence["issues"]) ? evidence["issues"].length : void 0;
		      const parts = [];
		      if (verdict) parts.push(`verdict: ${verdict}`);
		      if (issues !== void 0) parts.push(`issues: ${issues}`);
		      const reason = strField(payload, "reason");
		      if (reason) parts.push(reason);
		      return truncate(parts.join(" \xB7 "));
		    }
		    case "review/evidence-check": {
		      const results = Array.isArray(payload["results"]) ? payload["results"] : [];
		      const counts = results.reduce((acc, r) => {
		        const s = String(r["state"] ?? "?");
		        acc[s] = (acc[s] ?? 0) + 1;
		        return acc;
		      }, {});
		      return truncate(Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(" \xB7 "));
		    }
		    case "runtime/delivery-anchor-bound": {
		      const worktreeDir = strField(payload, "worktreeDir");
		      const baseSha = strField(payload, "baseSha");
		      return truncate(worktreeDir && baseSha ? `${worktreeDir} @ ${baseSha}` : worktreeDir || baseSha);
		    }
		    default:
		      return "";
		  }
		}
		function foldTimeline(events) {
		  const sorted = [...events].sort((a, b) => b.seq - a.seq);
		  const resumedByChain = /* @__PURE__ */ new Map();
		  for (const event of sorted) {
		    if (event.kind !== "runtime/round-opened") continue;
		    const payload = asRecord(event.payload);
		    const cause = strField(payload, "cause");
		    if (cause !== "continue" && cause !== "blocked-disposition") continue;
		    resumedByChain.set(event.chainId, Math.max(resumedByChain.get(event.chainId) ?? 0, event.seq));
		  }
		  const items = [];
		  for (const e of sorted) {
		    if (e.kind !== "task/heartbeat") {
		      const merge = e.kind === "task/commented" && e.author === "system" ? mergeCommentView(strField(asRecord(e.payload), "body")) : null;
		      const resumedSeq = e.kind === "runtime/interrupted" ? resumedByChain.get(e.chainId) ?? 0 : 0;
		      const staleException = e.kind === "runtime/interrupted" && resumedSeq > e.seq;
		      items.push({
		        seq: e.seq,
		        kind: e.kind,
		        label: staleException ? "\u6267\u884C\u4E2D\u65AD\uFF08\u5DF2\u6062\u590D\uFF09" : merge?.label ?? eventLabelOf(e.kind),
		        author: authorNameOf(e.author),
		        at: e.at,
		        summary: merge ? merge.summary : eventSummary(e),
		        exception: staleException ? false : merge ? merge.exception : isExceptionEvent(e),
		        status: staleException ? "success" : merge?.status ?? timelineStatusOf(e.kind)
		      });
		      continue;
		    }
		    const prev = items[items.length - 1];
		    if (prev && prev.kind === "task/heartbeat") {
		      prev.count = (prev.count ?? 1) + 1;
		      prev.lastAt = e.at;
		    } else {
		      items.push({
		        seq: e.seq,
		        kind: e.kind,
		        label: eventLabelOf(e.kind),
		        author: authorNameOf(e.author),
		        at: e.at,
		        lastAt: e.at,
		        count: 1,
		        summary: "",
		        exception: false,
		        status: timelineStatusOf(e.kind)
		      });
		    }
		  }
		  return items;
		}

		// client/TaskDrawer.tsx
		var import_jsx_runtime6 = require("react/jsx-runtime");
		var ROLE_NAME = {
		  v: "orchestrator",
		  p: "planner",
		  w: "wiki-bridge",
		  d: "fullstack-dev",
		  pt: "plan-review",
		  dt: "impl-review"
		};
		var TABS = [
		  ["overview", "\u6982\u89C8"],
		  ["timeline", "\u8F68\u8FF9"],
		  ["handoff", "\u4EA4\u63A5"],
		  ["spec", "\u89C4\u683C"],
		  ["comments", "\u8BC4\u8BBA"]
		];
		function newActionRequestId() {
		  const randomUUID = globalThis.crypto?.randomUUID;
		  return typeof randomUUID === "function" ? randomUUID.call(globalThis.crypto) : `board-action-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
		}
		function formatValue(value) {
		  if (Array.isArray(value)) return value.map(String).join(", ");
		  if (typeof value === "object" && value !== null) return JSON.stringify(value);
		  return String(value ?? "");
		}
		function formatTime(at) {
		  return new Date(at).toLocaleString();
		}
		function runStatusLabel(status) {
		  if (status === "not-run") return "\u672A\u6267\u884C";
		  if (status === "failure") return "\u5931\u8D25";
		  if (status === "run-fault") return "\u8FD0\u884C\u6545\u969C";
		  if (status === "satisfied") return "\u672C\u6B21\u6267\u884C\u6EE1\u8DB3\uFF08\u975E\u9A8C\u6536\uFF09";
		  return "\u672A\u77E5 / \u963B\u585E";
		}
		function reviewRoundsLabel(value, limit) {
		  return value === null ? `\u672A\u77E5/${limit}` : `${value}/${limit}`;
		}
		function TaskDrawer(props) {
		  const { task, events, handoff, specCard, chain } = props;
		  const contractEvidence = contractEvidenceOf(task, chain, events);
		  const blockInfo = blockInfoOf(task, events);
		  const nextHandler = nextHandlerOf(task, events);
		  const runtime = props.runtime ?? null;
		  const attention = taskAttentionOf(task, events, runtime);
		  const progressLabel = taskProgressLabel(task, events, runtime);
		  const chainProgress = props.chainProgress ?? chainProgressLabel(chain, events, [...props.upstream, task, ...props.downstream], (value) => value.id === task.id ? runtime : null);
		  const decision = props.chainDecision ?? (props.decision === void 0 ? taskDecisionOf(task, events, attention, runtime) : props.decision);
		  const waiting = props.waiting === void 0 ? taskWaitingOf(task, chain, events, runtime, [...props.upstream, task, ...props.downstream], chainProgress) : props.waiting;
		  const systemManaged = attention.kind === "system";
		  const humanDecision = attention.kind === "human-decision";
		  const phaseGateContinue = task.status === "done" && props.continueAction?.target.kind === "orchestration";
		  const showContinue = phaseGateContinue || task.status === "interrupted" && Boolean(props.continueAction) && (!!runtime?.v2 || attention.kind === "paused" || attention.kind === "unknown" || attention.kind === "system");
		  const showUnblock = task.status === "blocked" && props.dispositions?.length !== 0 && (runtime?.v2 ? !!task.blockedEpochId && runtime.actions.some((action) => action.kind === "disposition") : !systemManaged);
		  const showRetry = task.status === "failed" && !systemManaged;
		  const manualRecovery = phaseGateContinue || task.status === "interrupted" && Boolean(props.continueAction);
		  const [tab, setTab] = (0, import_react6.useState)("overview");
		  const [pending, setPending] = (0, import_react6.useState)(null);
		  const [waiveError, setWaiveError] = (0, import_react6.useState)(null);
		  const [waiveBusy, setWaiveBusy] = (0, import_react6.useState)(false);
		  const [waiveOk, setWaiveOk] = (0, import_react6.useState)(false);
		  const [waiveWarning, setWaiveWarning] = (0, import_react6.useState)(null);
		  const [unblockError, setUnblockError] = (0, import_react6.useState)(null);
		  const [unblockBusy, setUnblockBusy] = (0, import_react6.useState)(false);
		  const [unblockOk, setUnblockOk] = (0, import_react6.useState)(false);
		  const [continueBusy, setContinueBusy] = (0, import_react6.useState)(false);
		  const [continueError, setContinueError] = (0, import_react6.useState)(null);
		  const continueLabel = continueBusy ? "\u6B63\u5728\u6062\u590D\u2026" : runtime?.v2 && decision?.category === "budget" && props.continueAction?.grantsWindow !== false ? "\u6279\u51C6\u8FFD\u52A0\u9A8C\u8BC1\u9884\u7B97" : runtime?.v2 && decision?.category === "rework-limit" && props.continueAction?.grantsWindow !== false ? "\u6279\u51C6\u65B0\u589E\u8FD4\u5DE5\u7A97\u53E3" : runtime?.v2 && decision?.category === "superseded-gate" ? "\u6E05\u7406\u65E7\u95E8\u7981\u5E76\u7EE7\u7EED" : runtime?.v2 && humanDecision ? "\u786E\u8BA4\u540E\u7EE7\u7EED\u6062\u590D" : systemManaged ? "\u7EE7\u7EED\u6062\u590D" : "\u7EE7\u7EED";
		  const [continuedInterruption, setContinuedInterruption] = (0, import_react6.useState)(null);
		  const [rotateBusy, setRotateBusy] = (0, import_react6.useState)(false);
		  const [rotateError, setRotateError] = (0, import_react6.useState)(null);
		  const [rotatedSessionId, setRotatedSessionId] = (0, import_react6.useState)(null);
		  const [note, setNote] = (0, import_react6.useState)("");
		  const [comment, setComment] = (0, import_react6.useState)("");
		  const [sending, setSending] = (0, import_react6.useState)(false);
		  const [commentStatus, setCommentStatus] = (0, import_react6.useState)("");
		  const continueRequest = (0, import_react6.useRef)(null);
		  const timeline = timelineEventsFor(events, task);
		  const comments = timeline.filter((e) => e.kind === "task/commented");
		  const reviewOutcome = task.mode === "review-plan" || task.mode === "review-impl" ? events.filter((e) => e.taskId === task.id && e.kind.startsWith("review/")).at(-1)?.kind ?? null : null;
		  const canWaive = reviewOutcome === "review/failed" || reviewOutcome === "review/gave-up";
		  const submitComment = async () => {
		    const value = comment.trim();
		    if (!value || sending || continueBusy) return;
		    setSending(true);
		    setCommentStatus("");
		    try {
		      await props.onComment(value);
		      setComment("");
		      setCommentStatus("\u8BC4\u8BBA\u5DF2\u53D1\u9001");
		    } catch (error) {
		      setCommentStatus("\u8BC4\u8BBA\u53D1\u9001\u5931\u8D25\uFF0C\u8349\u7A3F\u5DF2\u4FDD\u7559\u3002" + String(error));
		    } finally {
		      setSending(false);
		    }
		  };
		  const arm = (kind) => {
		    setPending({ kind, value: "" });
		    if (kind === "archive") {
		      window.setTimeout(() => setPending((current) => current?.kind === "archive" ? null : current), 3e3);
		    }
		  };
		  const submitArchive = () => {
		    if (pending?.kind !== "archive") return;
		    setPending(null);
		    props.onAction({ type: "archive", taskId: task.id });
		  };
		  const submitContinue = async () => {
		    const action = props.continueAction;
		    if (!action || continueBusy || continuedInterruption === action.interruptionId) return;
		    const continuationNote = phaseGateContinue ? "" : note.trim();
		    if (continueRequest.current?.interruptionId !== action.interruptionId || continueRequest.current.note !== continuationNote) {
		      continueRequest.current = { interruptionId: action.interruptionId, requestId: newActionRequestId(), note: continuationNote };
		    }
		    setContinueError(null);
		    setContinueBusy(true);
		    try {
		      await props.onAction({
		        type: "continue",
		        taskId: task.id,
		        target: action.target,
		        expectedInterruptionId: action.interruptionId,
		        requestId: continueRequest.current.requestId,
		        ...continuationNote ? { continuationNote } : {}
		      });
		      setContinuedInterruption(action.interruptionId);
		    } catch (error) {
		      setContinueError("\u7EE7\u7EED\u5931\u8D25\uFF1A" + String(error));
		    } finally {
		      setContinueBusy(false);
		    }
		  };
		  const submitRotateSession = async () => {
		    const action = props.rotateSessionAction;
		    if (!action || rotateBusy || rotatedSessionId) return;
		    const requestId = action.requestId ?? newActionRequestId();
		    setRotateError(null);
		    setRotateBusy(true);
		    try {
		      await props.onAction({
		        type: "rotate-session",
		        taskId: task.id,
		        reason: `\u4EBA\u5DE5\u786E\u8BA4\u6362\u65B0\u4F1A\u8BDD\uFF1A${action.sessionId}`,
		        requestId
		      });
		      setRotatedSessionId(action.sessionId);
		    } catch (error) {
		      setRotateError("\u6362\u65B0\u4F1A\u8BDD\u5931\u8D25\uFF1A" + String(error));
		    } finally {
		      setRotateBusy(false);
		    }
		  };
		  const submitWaive = async () => {
		    if (pending?.kind !== "waive" || waiveBusy || waiveOk) return;
		    const reason = pending.value.trim();
		    if (!reason) {
		      setWaiveError("\u8BF7\u586B\u5199\u8C41\u514D\u7406\u7531\uFF08\u5FC5\u586B\uFF0C\u7528\u4E8E\u5BA1\u8BA1\u7559\u75D5\uFF09");
		      return;
		    }
		    setWaiveError(null);
		    setWaiveBusy(true);
		    try {
		      const result = await props.onAction({ type: "waive-review", taskId: task.id, reason });
		      setWaiveOk(true);
		      if (result?.committed && result.cancellationFailures?.length) {
		        setWaiveWarning("\u8C41\u514D\u5DF2\u63D0\u4EA4\uFF0C\u90E8\u5206\u4F1A\u8BDD\u4ECD\u53EF\u80FD\u8FD0\u884C\u3002\u8BF7\u624B\u52A8\u505C\u6B62\u4EE5\u4E0B\u4F1A\u8BDD\uFF1A" + result.cancellationFailures.map((failure) => failure.sessionId).join("\u3001"));
		      } else {
		        window.setTimeout(() => {
		          setPending(null);
		          setWaiveOk(false);
		        }, 800);
		      }
		    } catch (err) {
		      setWaiveError("\u8C41\u514D\u5931\u8D25\uFF1A" + String(err));
		    } finally {
		      setWaiveBusy(false);
		    }
		  };
		  const submitUnblock = async () => {
		    if (pending?.kind !== "unblock") return;
		    const reason = pending.value.trim();
		    if (!pending.disposition || props.dispositions && !props.dispositions.includes(pending.disposition)) {
		      setUnblockError("\u8BF7\u5148\u9009\u62E9\u5904\u7F6E\u65B9\u5F0F");
		      return;
		    }
		    if (!reason) {
		      setUnblockError("\u8BF7\u586B\u5199\u8865\u5145\u8BF4\u660E\uFF08\u5FC5\u586B\uFF0C\u7528\u4E8E\u5BA1\u8BA1\u7559\u75D5\uFF09");
		      return;
		    }
		    setUnblockError(null);
		    setUnblockBusy(true);
		    const requestFingerprint = JSON.stringify([task.id, task.blockedEpochId ?? null, pending.disposition, reason]);
		    const requestId = pending.requestFingerprint === requestFingerprint && pending.requestId ? pending.requestId : newActionRequestId();
		    setPending({ ...pending, requestId, requestFingerprint });
		    try {
		      const result = await props.onAction({
		        type: "unblock",
		        taskId: task.id,
		        reason,
		        disposition: pending.disposition,
		        requestId,
		        expectedBlockEpochId: task.blockedEpochId ?? void 0
		      });
		      if (result && result.ok === false) throw new Error("server rejected the action");
		      setUnblockOk(true);
		      window.setTimeout(() => {
		        setPending(null);
		        setUnblockOk(false);
		      }, 800);
		    } catch (err) {
		      setUnblockError("\u89E3\u9664\u963B\u585E\u5931\u8D25\uFF1A" + String(err));
		      setUnblockOk(false);
		    } finally {
		      setUnblockBusy(false);
		    }
		  };
		  return /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-detail", children: [
		    /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("header", { className: "dsh-kb-detail__header", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", "aria-label": "\u8FD4\u56DE\u4EFB\u52A1\u5217\u8868", onClick: props.onClose, children: "\u2190" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { className: `dsh-kb-profile dsh-kb-profile--${task.assignee}`, children: task.assignee.toUpperCase() }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-detail__identity", children: [
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: task.title }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("span", { children: [
		          task.id,
		          " \xB7 ",
		          task.mode,
		          " \xB7 attempt ",
		          task.attempts + 1
		        ] })
		      ] }),
		      props.unreadCount ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("button", { type: "button", className: "dsh-kb-unread", onClick: () => setTab("timeline"), children: [
		        props.unreadCount,
		        " \u6761\u65B0\u66F4\u65B0"
		      ] }) : null,
		      !props.readOnly && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-detail__actions", children: [
		        showContinue && props.continueAction && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", disabled: sending || !!comment.trim() || continueBusy || continuedInterruption === props.continueAction.interruptionId, onClick: () => void submitContinue(), children: continueLabel }),
		        props.rotateSessionAction && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", disabled: rotateBusy || !!rotatedSessionId, onClick: () => void submitRotateSession(), children: rotatedSessionId ? "\u5DF2\u6362\u65B0\u4F1A\u8BDD" : rotateBusy ? "\u6B63\u5728\u6362\u65B0\u4F1A\u8BDD\u2026" : "\u6362\u65B0\u4F1A\u8BDD\u7EE7\u7EED" }),
		        showUnblock && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", onClick: () => {
		          setPending({ kind: "unblock", value: "", disposition: props.dispositions?.length === 1 && props.dispositions[0] === "continue" ? "continue" : void 0 });
		          setUnblockError(null);
		          setUnblockOk(false);
		        }, children: "\u89E3\u9664\u963B\u585E" }),
		        showRetry && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", onClick: () => props.onAction({ type: "retry", taskId: task.id }), children: "\u91CD\u8BD5" }),
		        ["done", "failed"].includes(task.status) && !systemManaged && !phaseGateContinue && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", "data-confirming": pending?.kind === "archive" || void 0, onClick: pending?.kind === "archive" ? submitArchive : () => arm("archive"), children: pending?.kind === "archive" ? "\u786E\u8BA4\u5F52\u6863" : "\u5F52\u6863" }),
		        canWaive && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)(
		          "button",
		          {
		            type: "button",
		            onClick: () => {
		              setPending({ kind: "waive", value: "" });
		              setWaiveError(null);
		              setWaiveWarning(null);
		              setWaiveOk(false);
		            },
		            children: "\u8C41\u514D\u8BC4\u5BA1"
		          }
		        )
		      ] })
		    ] }),
		    !props.readOnly && showContinue && props.continueAction && !phaseGateContinue && continuedInterruption !== props.continueAction.interruptionId && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("section", { "aria-label": "\u4E2D\u65AD\u6062\u590D", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("label", { children: [
		        "\u7EED\u8DD1\u8BF4\u660E\uFF08\u9009\u586B\uFF09",
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)(
		          "textarea",
		          {
		            className: "dsh-kb-comment-input",
		            "aria-label": "\u7EED\u8DD1\u8BF4\u660E",
		            rows: 2,
		            value: note,
		            disabled: continueBusy,
		            onChange: (event) => setNote(event.target.value),
		            placeholder: "\u8865\u5145\u5DF2\u5904\u7406\u7684\u4E8B\u9879\u6216\u4E0B\u4E00\u6B65\u8981\u6C42\uFF0C\u518D\u70B9\u300C\u7EE7\u7EED\u300D"
		          }
		        )
		      ] }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("small", { children: comment.trim() ? "\u8BF7\u5148\u53D1\u9001\u6216\u6E05\u7A7A\u8BC4\u8BBA\u8349\u7A3F\u3002" : "\u7EE7\u7EED\u65F6\u4F1A\u5E26\u4E0A\u672C\u6B21\u4E2D\u65AD\u671F\u95F4\u7684\u4EBA\u5DE5\u8BC4\u8BBA\u548C\u7EED\u8DD1\u8BF4\u660E\u3002" })
		    ] }),
		    continueError && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { role: "alert", children: continueError }),
		    rotateError && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { role: "alert", children: rotateError }),
		    rotatedSessionId && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { role: "status", children: "\u5DF2\u6362\u65B0\u4F1A\u8BDD\uFF0C\u7B49\u5F85\u7CFB\u7EDF\u6D3E\u53D1\u3002" }),
		    showContinue && props.continueAction && continuedInterruption === props.continueAction.interruptionId && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { role: "status", children: "\u5DF2\u63D0\u4EA4\u7EE7\u7EED\u8BF7\u6C42\uFF0C\u7B49\u5F85\u7CFB\u7EDF\u6D3E\u53D1\u3002" }),
		    props.actionError?.taskId === task.id && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-action-error", role: "alert", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("span", { children: [
		        "\u64CD\u4F5C\u5931\u8D25\uFF1A",
		        props.actionError.message
		      ] }),
		      props.onRetry && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", onClick: props.onRetry, children: "\u91CD\u8BD5\u64CD\u4F5C" })
		    ] }),
		    task.status === "done" && handoff && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("section", { "aria-label": "\u5B8C\u6210\u56DE\u6267", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: progressLabel }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("p", { children: [
		        "\u6574\u94FE\u72B6\u6001\uFF1A",
		        chainProgress
		      ] }),
		      waiting ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("p", { children: [
		          "\u5F53\u524D\u7B49\u5F85\uFF1A",
		          waiting.waitingFor
		        ] }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("p", { children: [
		          "\u4E0B\u4E00\u6B65\uFF1A",
		          waiting.nextStep
		        ] })
		      ] }) : null,
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { children: handoff.summary }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("p", { children: [
		        "\u4E0B\u4E00\u5904\u7406\u65B9\uFF1A",
		        nextHandler ? `${nextHandler.assignee.toUpperCase()} / ${ROLE_NAME[nextHandler.assignee]}\uFF08${nextHandler.taskId}\uFF09` : "\u672A\u77E5\uFF08\u65E0\u6301\u4E45\u8DEF\u7531\u8BB0\u5F55\uFF09"
		      ] })
		    ] }),
		    systemManaged && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: `dsh-kb-system-note${manualRecovery ? " dsh-kb-system-note--interrupted" : ""}`, role: "status", children: runtime?.v2 && task.status === "blocked" ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
		      showUnblock ? "\u53EF\u7533\u8BF7\u590D\u6838\uFF0C\u6761\u4EF6\u6EE1\u8DB3\u540E\u7EE7\u7EED\u539F\u5361\u3002" : "\u963B\u585E\u6761\u4EF6\u5C1A\u672A\u6838\u5B9E\u3002",
		      attention.reason
		    ] }) : manualRecovery || runtime?.v2 && task.status === "interrupted" ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
		      "\u4E2D\u65AD\uFF1A",
		      compactInterruptionReason(attention.reason)
		    ] }) : /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
		      "\u7CFB\u7EDF\u6B63\u5728\u5904\u7406\uFF0C\u65E0\u9700\u64CD\u4F5C\u3002\u6280\u672F\u8BCA\u65AD\u4FDD\u7559\u5728\u5BA1\u8BA1\u8BB0\u5F55\u4E2D\u3002",
		      attention.reason ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { className: "dsh-kb-system-note__detail", children: attention.reason }) : null
		    ] }) }),
		    attention.kind === "paused" && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-system-note", role: "status", children: "\u5DF2\u6309\u4F60\u7684\u64CD\u4F5C\u6682\u505C\u3002" }),
		    humanDecision && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-system-note", role: "status", children: [
		      "\u9700\u8981\u4F60\u51B3\u5B9A\uFF1A",
		      attention.reason || "\u5F53\u524D\u4EFB\u52A1\u9700\u8981\u4E1A\u52A1\u51B3\u7B56\u3002"
		    ] }),
		    decision ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)(DecisionSummary, { decision, showDiagnostic: true }) : null,
		    waiting && task.status !== "done" ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("section", { className: "dsh-kb-system-note", "aria-label": "\u5F53\u524D\u7B49\u5F85", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { children: [
		        "\u5F53\u524D\u7B49\u5F85\uFF1A",
		        waiting.waitingFor
		      ] }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { children: [
		        "\u4E0B\u4E00\u6B65\uFF1A",
		        waiting.nextStep
		      ] }),
		      waiting.risk ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { children: [
		        "\u98CE\u9669\uFF1A",
		        waiting.risk
		      ] }) : null
		    ] }) : null,
		    /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { role: "tablist", "aria-label": "\u4EFB\u52A1\u8BE6\u60C5", children: TABS.map(([id, label]) => /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", role: "tab", "aria-selected": tab === id, onClick: () => setTab(id), children: label }, id)) }),
		    tab === "overview" && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("section", { role: "tabpanel", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "Workflow \u4E0A\u4E0B\u6587" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("p", { children: [
		        props.upstream.at(-1)?.title ?? "\u65E0\u4E0A\u6E38",
		        " \u2192 ",
		        task.title,
		        " \u2192 ",
		        props.downstream[0]?.title ?? "\u65E0\u4E0B\u6E38"
		      ] }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dl", { children: [
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "Profile" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dd", { children: [
		          task.assignee.toUpperCase(),
		          " / ",
		          ROLE_NAME[task.assignee]
		        ] }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u5F53\u524D\u4EFB\u52A1\u8D23\u4EFB\u89D2\u8272" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dd", { children: [
		          "\u5F53\u524D\u4EFB\u52A1\u8D23\u4EFB\u89D2\u8272\uFF1A",
		          task.assignee.toUpperCase(),
		          " / ",
		          ROLE_NAME[task.assignee]
		        ] }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u4E0B\u4E00\u5904\u7406\u65B9" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dd", { children: [
		          "\u4E0B\u4E00\u5904\u7406\u65B9\uFF1A",
		          nextHandler ? `${nextHandler.assignee.toUpperCase()} / ${ROLE_NAME[nextHandler.assignee]}\uFF08${nextHandler.taskId}\uFF09` : "\u672A\u77E5\uFF08\u65E0\u6301\u4E45\u8DEF\u7531\u8BB0\u5F55\uFF09"
		        ] }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u72B6\u6001" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dd", { children: progressLabel }),
		        waiting ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u5F53\u524D\u7B49\u5F85" }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dd", { children: waiting.waitingFor }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u4E0B\u4E00\u6B65" }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dd", { children: waiting.nextStep })
		        ] }) : null,
		        chainProgress ? /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u6574\u94FE\u72B6\u6001" }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dd", { children: [
		            "\u6574\u94FE\u72B6\u6001\uFF1A",
		            chainProgress
		          ] })
		        ] }) : null,
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "Chain" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dd", { children: chain.title }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u4F18\u5148\u7EA7" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dd", { children: task.priority }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u5FC3\u8DF3" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dd", { children: task.heartbeats.length }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u4F9D\u8D56" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dd", { children: props.parentTasks && props.parentTasks.length > 0 ? props.parentTasks.map((p) => p.title).join(" \u2192 ") : "\u65E0" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u5C1D\u8BD5\u6B21\u6570" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dd", { children: [
		          task.attempts,
		          " \u6B21",
		          !systemManaged && task.status === "failed" ? " \xB7 \u53EF\u7ACB\u5373\u91CD\u8BD5" : !systemManaged && task.status === "blocked" ? " \xB7 \u89E3\u9664\u963B\u585E\u540E\u53EF\u91CD\u8BD5" : ""
		        ] }),
		        blockInfo && !systemManaged && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u963B\u585E\u8BCA\u65AD" }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dd", { children: [
		            blockCategoryLabel(blockInfo.category),
		            " \xB7 \u8D23\u4EFB\u65B9\uFF1A",
		            blockOwnerLabel(blockInfo.owner),
		            " \xB7 blocked ",
		            blockInfo.blockCount,
		            " \u6B21 \xB7 \u5DF2\u89E3\u9664 ",
		            blockInfo.unblockCount,
		            " \u6B21 \xB7 \u4E0A\u6B21\u5904\u7F6E\uFF1A",
		            blockDispositionLabel(blockInfo.lastDisposition)
		          ] })
		        ] })
		      ] }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { children: task.body || "\u65E0\u9644\u52A0\u4EFB\u52A1\u63CF\u8FF0" }),
		      contractEvidence && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("section", { className: "dsh-kb-contract-evidence", "aria-label": "v2 \u534F\u8BAE\u8BC1\u636E", children: [
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "v2 \u534F\u8BAE\u8BC1\u636E" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dl", { children: [
		          task.assignee === "d" && task.mode === "execute" && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "D GREEN\u8FD0\u884C" }),
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dd", { children: [
		              "D GREEN\u8FD0\u884C\uFF1A",
		              runStatusLabel(contractEvidence.runStatus)
		            ] }),
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "D GREEN\u5931\u8D25" }),
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dd", { children: [
		              "D GREEN\u5931\u8D25\uFF1A",
		              contractEvidence.greenFailureCount === null || contractEvidence.greenFailureLimit === null ? "\u672A\u77E5" : `${contractEvidence.greenFailureCount}/${contractEvidence.greenFailureLimit}`
		            ] })
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "PT\u771F\u5B9E\u8FD4\u5DE5" }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dd", { children: [
		            "PT\u771F\u5B9E\u8FD4\u5DE5\uFF1A",
		            reviewRoundsLabel(contractEvidence.ptReviewRounds, contractEvidence.reviewRoundLimit)
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "DT\u771F\u5B9E\u8FD4\u5DE5" }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("dd", { children: [
		            "DT\u771F\u5B9E\u8FD4\u5DE5\uFF1A",
		            reviewRoundsLabel(contractEvidence.dtReviewRounds, contractEvidence.reviewRoundLimit)
		          ] }),
		          (task.assignee === "d" || task.assignee === "dt") && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dt", { children: "\u9A8C\u6536\u7ED3\u679C" }),
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("dd", { children: "\u9A8C\u6536\u7ED3\u679C\uFF1A\u672A\u77E5\uFF08ReviewResult \u5185\u5BB9\u672A\u8BFB\u53D6\uFF09" })
		          ] })
		        ] })
		      ] })
		    ] }),
		    tab === "timeline" && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("section", { role: "tabpanel", children: (() => {
		      const items = foldTimeline(timeline);
		      return /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("ol", { className: "dsh-kb-timeline", children: items.map((item, i) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(
		        "li",
		        {
		          className: `dsh-kb-timeline__item dsh-kb-timeline__item--${item.status}${i === 0 ? " dsh-kb-timeline__item--latest" : ""}`,
		          "data-exception": item.exception || void 0,
		          children: [
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-timeline__axis", children: /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { className: "dsh-kb-timeline__dot", "aria-hidden": "true" }) }),
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-timeline__body", children: [
		              /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-timeline__row", children: [
		                /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { className: "dsh-kb-timeline__label", children: item.count ? `${item.label}\uFF08${item.count} \u6B21\uFF09` : item.label }),
		                /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("time", { dateTime: new Date(item.at).toISOString(), children: formatTime(item.at) })
		              ] }),
		              item.summary && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { className: "dsh-kb-timeline__summary", title: item.summary, children: item.summary }),
		              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { className: "dsh-kb-timeline__author", children: item.author })
		            ] })
		          ]
		        },
		        item.seq
		      )) });
		    })() }),
		    tab === "handoff" && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("section", { role: "tabpanel", children: [
		      props.parentTasks && props.parentTasks.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "\u7236\u4EFB\u52A1\u539F\u6587" }),
		        props.parentTasks.map((p) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("p", { children: [
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: p.title }),
		          p.body ? `\uFF1A${p.body}` : "\uFF08\u65E0\u6B63\u6587\uFF09"
		        ] }, p.id))
		      ] }),
		      props.parentHandoffs.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(import_jsx_runtime6.Fragment, { children: [
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "\u7236\u4EFB\u52A1\u4EA4\u63A5" }),
		        props.parentHandoffs.map((h, i) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("p", { children: [
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: h.summary }),
		          " ",
		          formatValue(h.metadata)
		        ] }, i))
		      ] }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "\u5F53\u524D\u4EFB\u52A1\u4EA4\u63A5" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { children: handoff?.summary ?? "\u5F53\u524D\u4EFB\u52A1\u5C1A\u65E0\u4EA4\u63A5" }),
		      handoff && Object.entries(handoff.metadata).map(([key, value]) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("p", { children: [
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: key }),
		        ": ",
		        formatValue(value)
		      ] }, key))
		    ] }),
		    tab === "spec" && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("section", { role: "tabpanel", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "Problem" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { children: specCard?.sections.problem ?? "\u65E0\u89C4\u683C\u5361" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "Solution" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { children: specCard?.sections.solution ?? "\u65E0" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "User stories" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { children: specCard?.sections.user_stories.join("; ") || "\u65E0" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "Implementation decisions" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { children: specCard?.sections.impl_decisions.join("; ") || "\u65E0" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "Testing" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { children: specCard?.sections.testing ?? "\u65E0" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "Out of scope" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { children: specCard?.sections.out_of_scope ?? "\u65E0" }),
		      /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("h4", { children: "\u9644\u4EF6" }),
		      specCard && specCard.attachments.length > 0 ? /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("ul", { className: "dsh-kb-spec-attachments", children: specCard.attachments.map((a) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("li", { children: [
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("span", { className: "dsh-kb-spec-attachment__kind", children: a.kind }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: a.name }),
		        " ",
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("code", { children: a.ref })
		      ] }, `${a.name}-${a.ref}`)) }) : /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("p", { children: "\u65E0\u9644\u4EF6" })
		    ] }),
		    tab === "comments" && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("section", { role: "tabpanel", children: [
		      comments.map((event) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("p", { children: [
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: event.author }),
		        " ",
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("time", { dateTime: new Date(event.at).toISOString(), children: formatTime(event.at) }),
		        ": ",
		        String(event.payload["body"])
		      ] }, event.seq)),
		      !props.readOnly && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { children: [
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)(
		          "textarea",
		          {
		            className: "dsh-kb-comment-input",
		            "aria-label": "\u6DFB\u52A0\u8BC4\u8BBA",
		            rows: 2,
		            placeholder: "\u6DFB\u52A0\u8BC4\u8BBA\uFF0C\u56DE\u8F66\u53D1\u9001",
		            value: comment,
		            disabled: sending || continueBusy,
		            onChange: (event) => {
		              setComment(event.target.value);
		              setCommentStatus("");
		            },
		            onKeyDown: (event) => {
		              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
		              event.preventDefault();
		              void submitComment();
		            }
		          }
		        ),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", disabled: !comment.trim() || sending || continueBusy, onClick: () => void submitComment(), children: sending ? "\u53D1\u9001\u4E2D\u2026" : "\u53D1\u9001\u8BC4\u8BBA" }),
		        /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("small", { children: " Shift + Enter \u6362\u884C\uFF0C\u53D1\u9001\u8BC4\u8BBA\u4E0D\u4F1A\u542F\u52A8\u4EFB\u52A1\u3002" }),
		        commentStatus && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { role: "status", children: commentStatus })
		      ] })
		    ] }),
		    !props.readOnly && showUnblock && pending?.kind === "unblock" && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-rename-overlay", onClick: (e) => {
		      e.stopPropagation();
		      if (!unblockBusy) {
		        setPending(null);
		        setUnblockError(null);
		      }
		    }, children: /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(
		      "div",
		      {
		        className: "dsh-kb-rename-modal",
		        role: "dialog",
		        "aria-modal": "true",
		        "aria-label": "\u89E3\u9664\u963B\u585E",
		        onClick: (e) => e.stopPropagation(),
		        children: [
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-rename-modal__label", children: "\u89E3\u9664\u963B\u585E" }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-delete-modal__text", children: [
		            "\u300C",
		            task.title,
		            "\u300D\uFF08",
		            task.id,
		            "\uFF09\u73B0\u5728\u505C\u5728\u8FD9\u91CC\uFF0C\u5148\u770B\u6E05\u539F\u56E0\uFF0C\u518D\u51B3\u5B9A\u8BA9\u5B83\u600E\u4E48\u7EE7\u7EED\u3002"
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-unblock-diagnosis", "aria-label": "\u963B\u585E\u8BCA\u65AD", children: [
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { children: [
		              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: "\u963B\u585E\u7C7B\u578B\uFF1A" }),
		              blockCategoryLabel(blockInfo?.category ?? "unknown")
		            ] }),
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { children: [
		              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: "\u8C01\u8BE5\u5904\u7406\uFF1A" }),
		              blockOwnerLabel(blockInfo?.owner ?? "unknown")
		            ] }),
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { children: [
		              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: "\u5386\u53F2\uFF1A" }),
		              "blocked ",
		              blockInfo?.blockCount ?? 0,
		              " \u6B21 \xB7 \u5DF2\u89E3\u9664 ",
		              blockInfo?.unblockCount ?? 0,
		              " \u6B21",
		              blockInfo?.lastResult === "reblocked" ? " \xB7 \u4E0A\u6B21\u89E3\u9664\u540E\u4ECD\u5931\u8D25" : ""
		            ] }),
		            blockInfo && blockInfo.failedChecks.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { children: [
		              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: "\u5361\u4F4F\u7684\u68C0\u67E5\uFF1A" }),
		              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("ul", { children: blockInfo.failedChecks.map((check) => /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("li", { children: check }, check)) })
		            ] })
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("fieldset", { className: "dsh-kb-unblock-choice", children: [
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("legend", { children: "\u8BA9\u5B83\u600E\u4E48\u7EE7\u7EED" }),
		            [
		              ["continue", "\u7EE7\u7EED\u4FEE\uFF08\u539F\u5361\u7EED\u8DD1\uFF09", "\u73AF\u5883\u6062\u590D\u540E\uFF0C\u586B\u5199\u8BF4\u660E\u5E76\u4ECE\u539F\u5361\u7EE7\u7EED"],
		              ["external-fixed", "\u6211\u6539\u597D\u4E86\u5916\u90E8\u6761\u4EF6", "\u4F8B\u5982\u5DE5\u5177\u5DF2\u5B89\u88C5\u3001\u4F9D\u8D56\u5DF2\u6062\u590D\uFF0C\u8BA9\u5B83\u91CD\u65B0\u9A8C\u8BC1"],
		              ["redirect", "\u6362\u4E2A\u65B9\u5411", "\u7ED9\u51FA\u65B0\u6307\u4EE4\uFF1B\u6D89\u53CA\u5DF2\u6279\u51C6\u8303\u56F4\u65F6\u4ECD\u8D70\u6B63\u5F0F\u4FEE\u8BA2"],
		              ["abandon", "\u653E\u5F03\u91CD\u5EFA", "\u5F52\u6863\u672C\u5361\uFF0C\u65B0\u6D3E\u540C\u89D2\u8272\u5361\uFF0C\u7EE7\u627F\u7236\u4EFB\u52A1\u4E0E\u5408\u540C"]
		            ].filter(([value]) => !props.dispositions || props.dispositions.includes(value)).map(([value, label, hint]) => /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("label", { children: [
		              /* @__PURE__ */ (0, import_jsx_runtime6.jsx)(
		                "input",
		                {
		                  type: "radio",
		                  name: `unblock-disposition-${task.id}`,
		                  value,
		                  checked: pending.disposition === value,
		                  onChange: () => {
		                    setPending({ ...pending, disposition: value });
		                    if (unblockError) setUnblockError(null);
		                  }
		                }
		              ),
		              /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("span", { children: [
		                /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("strong", { children: label }),
		                /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("small", { children: hint })
		              ] })
		            ] }, value))
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)(
		            "input",
		            {
		              className: "dsh-kb-comment-input",
		              "aria-label": "\u8865\u5145\u8BF4\u660E",
		              placeholder: pending.disposition === "continue" ? "\u8BF4\u660E\u8981\u89D2\u8272\u91CD\u70B9\u4FEE\u6B63\u4EC0\u4E48\uFF08\u5FC5\u586B\uFF09" : pending.disposition === "external-fixed" ? "\u8BF4\u660E\u4F60\u4FEE\u597D\u4E86\u4EC0\u4E48\uFF08\u5FC5\u586B\uFF09" : pending.disposition === "redirect" ? "\u8BF4\u660E\u65B0\u65B9\u5411\uFF08\u5FC5\u586B\uFF09" : pending.disposition === "abandon" ? "\u8BF4\u660E\u4E3A\u4EC0\u4E48\u653E\u5F03\u91CD\u5EFA\uFF08\u5FC5\u586B\uFF09" : "\u8BF7\u5148\u9009\u62E9\u5904\u7F6E\u65B9\u5F0F",
		              disabled: !pending.disposition,
		              value: pending.value,
		              onChange: (e) => {
		                setPending({ ...pending, value: e.target.value });
		                if (unblockError) setUnblockError(null);
		              },
		              onKeyDown: (e) => {
		                if (e.key === "Enter") void submitUnblock();
		              }
		            }
		          ),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-rename-modal__hint", children: pending.disposition ? `\u5904\u7F6E\u300C${pending.disposition === "continue" ? "\u7EE7\u7EED\u4FEE" : pending.disposition === "external-fixed" ? "\u5916\u90E8\u5DF2\u4FEE\u590D" : pending.disposition === "redirect" ? "\u6362\u65B9\u5411" : "\u653E\u5F03\u91CD\u5EFA"}\u300D\uFF1B\u8BF4\u660E\u4F1A\u5199\u5165\u4E8B\u4EF6\u5BA1\u8BA1\u3002` : "\u5148\u9009\u4E00\u4E2A\u5904\u7F6E\u65B9\u5F0F\uFF0C\u8F93\u5165\u6846\u624D\u4F1A\u542F\u7528\u3002" }),
		          unblockError && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-delete-modal__error", role: "alert", children: unblockError }),
		          unblockOk && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-rename-modal__success", role: "status", children: pending.disposition === "abandon" ? "\u2713 \u5DF2\u5F52\u6863\u539F\u5361\u5E76\u521B\u5EFA\u66FF\u4EE3\u5361" : "\u2713 \u5DF2\u89E3\u9664\u963B\u585E\uFF0C\u4EFB\u52A1\u53EF\u7EE7\u7EED\u5904\u7406" }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-rename-modal__actions", children: [
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", className: "dsh-kb-rename-cancel", disabled: unblockBusy, onClick: () => {
		              setPending(null);
		              setUnblockError(null);
		            }, children: "\u53D6\u6D88" }),
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", className: "dsh-kb-rename-save", disabled: unblockBusy || unblockOk, onClick: () => void submitUnblock(), children: unblockOk ? "\u5DF2\u63D0\u4EA4" : unblockBusy ? "\u5904\u7406\u4E2D\u2026" : pending.disposition === "abandon" ? "\u786E\u8BA4\u653E\u5F03\u5E76\u91CD\u5EFA" : "\u786E\u8BA4\u89E3\u9664" })
		          ] })
		        ]
		      }
		    ) }),
		    !props.readOnly && pending?.kind === "waive" && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-rename-overlay", onClick: (e) => {
		      e.stopPropagation();
		      if (!waiveBusy) {
		        setPending(null);
		        setWaiveError(null);
		      }
		    }, children: /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)(
		      "div",
		      {
		        className: "dsh-kb-rename-modal",
		        role: "dialog",
		        "aria-modal": "true",
		        "aria-label": "\u8C41\u514D\u8BC4\u5BA1",
		        onClick: (e) => e.stopPropagation(),
		        children: [
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-rename-modal__label", children: "\u8C41\u514D\u8BC4\u5BA1" }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-delete-modal__text", children: [
		            "\u8C41\u514D\u300C",
		            task.title,
		            "\u300D\uFF08",
		            task.id,
		            "\uFF09\u7684\u8BC4\u5BA1\u7ED3\u8BBA\uFF1A\u88AB\u8BC4\u5BA1\u5361\u7F6E\u4E3A waived\uFF0C\u94FE\u8DEF\u6309\u8BC4\u5BA1\u901A\u8FC7\u7EE7\u7EED\u63A8\u8FDB\uFF08\u8BE5\u8BC4\u5BA1\u7684\u9057\u7559\u95EE\u9898\u4ECD\u4F5C\u4E3A\u975E\u963B\u585E\u5EFA\u8BAE\u4F20\u4E0B\u6E38\uFF09\u3002\u8BF7\u586B\u5199\u8C41\u514D\u7406\u7531\u3002"
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)(
		            "input",
		            {
		              className: "dsh-kb-comment-input",
		              "aria-label": "\u8C41\u514D\u7406\u7531",
		              placeholder: "\u8C41\u514D\u7406\u7531\uFF08\u5FC5\u586B\uFF09",
		              autoFocus: true,
		              value: pending.value,
		              onChange: (e) => {
		                setPending({ kind: "waive", value: e.target.value });
		                if (waiveError) setWaiveError(null);
		              },
		              onKeyDown: (e) => {
		                if (e.key === "Enter") void submitWaive();
		              }
		            }
		          ),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-rename-modal__hint", children: "\u8C41\u514D\u7406\u7531\u5FC5\u586B\uFF08\u5BA1\u8BA1\u7559\u75D5\uFF09\uFF1B\u586B\u5199\u540E\u70B9\u300C\u786E\u8BA4\u8C41\u514D\u300D\u3002" }),
		          waiveWarning && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-delete-modal__error", role: "alert", children: waiveWarning }),
		          waiveError && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-delete-modal__error", role: "alert", children: waiveError }),
		          waiveOk && /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("div", { className: "dsh-kb-rename-modal__success", role: "status", children: "\u2713 \u5DF2\u8C41\u514D\uFF0C\u94FE\u8DEF\u5C06\u7EE7\u7EED\u63A8\u8FDB" }),
		          /* @__PURE__ */ (0, import_jsx_runtime6.jsxs)("div", { className: "dsh-kb-rename-modal__actions", children: [
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", className: "dsh-kb-rename-cancel", disabled: waiveBusy, onClick: () => {
		              setPending(null);
		              setWaiveError(null);
		              setWaiveWarning(null);
		              setWaiveOk(false);
		            }, children: waiveOk ? "\u5173\u95ED" : "\u53D6\u6D88" }),
		            /* @__PURE__ */ (0, import_jsx_runtime6.jsx)("button", { type: "button", className: "dsh-kb-rename-save", disabled: waiveBusy || waiveOk, onClick: () => void submitWaive(), children: waiveOk ? "\u5DF2\u8C41\u514D" : waiveBusy ? "\u8C41\u514D\u4E2D\u2026" : "\u786E\u8BA4\u8C41\u514D" })
		          ] })
		        ]
		      }
		    ) })
		  ] });
		}

		// client/KanbanBoard.tsx
		var import_jsx_runtime7 = require("react/jsx-runtime");
		function createBoardViewState() {
		  return { collapsed: null, query: "", statusFilter: [], showHistory: false, selectedId: null, scrollTop: 0 };
		}
		function KanbanBoard(props) {
		  const { board } = props.snapshot;
		  const [collapsed, setCollapsed] = (0, import_react7.useState)(() => props.viewState?.collapsed ? new Set(props.viewState.collapsed) : null);
		  const [query, setQuery] = (0, import_react7.useState)(() => props.viewState?.query ?? "");
		  const [statusFilter, setStatusFilter] = (0, import_react7.useState)(() => new Set(props.viewState?.statusFilter ?? []));
		  const [showHistory, setShowHistory] = (0, import_react7.useState)(() => props.viewState?.showHistory ?? false);
		  const [selectedId, setSelectedId] = (0, import_react7.useState)(() => props.viewState?.selectedId ?? history.state?.kanbanTaskId ?? null);
		  const [failedAction, setFailedAction] = (0, import_react7.useState)(null);
		  const listRef = (0, import_react7.useRef)(null);
		  const saved = (0, import_react7.useRef)({
		    collapsed: props.viewState?.collapsed ?? [],
		    scrollTop: props.viewState?.scrollTop ?? 0
		  });
		  const snapshotRef = (0, import_react7.useRef)(props.snapshot);
		  snapshotRef.current = props.snapshot;
		  const detailOpenedSeq = (0, import_react7.useRef)(null);
		  (0, import_react7.useEffect)(() => {
		    if (!props.viewState) return;
		    Object.assign(props.viewState, {
		      collapsed: collapsed ? [...collapsed] : null,
		      query,
		      statusFilter: [...statusFilter],
		      showHistory,
		      selectedId
		    });
		  }, [props.viewState, collapsed, query, statusFilter, showHistory, selectedId]);
		  (0, import_react7.useEffect)(() => {
		    if (!selectedId && listRef.current && props.viewState) listRef.current.scrollTop = props.viewState.scrollTop;
		  }, [selectedId, props.viewState]);
		  (0, import_react7.useEffect)(() => {
		    const onPop = () => {
		      const id = history.state?.kanbanTaskId ?? null;
		      detailOpenedSeq.current = id ? snapshotRef.current.lastSeq : null;
		      setSelectedId(id);
		      if (!id) {
		        setCollapsed(new Set(saved.current.collapsed));
		        requestAnimationFrame(() => {
		          if (listRef.current) listRef.current.scrollTop = saved.current.scrollTop;
		        });
		      }
		    };
		    window.addEventListener("popstate", onPop);
		    return () => window.removeEventListener("popstate", onPop);
		  }, []);
		  (0, import_react7.useEffect)(() => {
		    const onKey = (e) => {
		      if (e.key === "Escape" && selectedId) history.back();
		    };
		    window.addEventListener("keydown", onKey);
		    return () => window.removeEventListener("keydown", onKey);
		  }, [selectedId]);
		  const views = (0, import_react7.useMemo)(() => {
		    if (!board) return [];
		    const now = Date.now();
		    const primary = deriveWorkflowBoard(board, { selectedTaskId: selectedId, now, statusFilter });
		    if (!showHistory || statusFilter.size !== 0) return primary;
		    const known = new Set(primary.map((view) => view.chain.id));
		    const completed = deriveWorkflowBoard(board, { selectedTaskId: selectedId, now, statusFilter: /* @__PURE__ */ new Set(["completed"]) });
		    return [...primary, ...completed.filter((view) => !known.has(view.chain.id))];
		  }, [board, selectedId, statusFilter, showHistory]);
		  const visibleViews = (0, import_react7.useMemo)(
		    () => views.filter((view) => showHistory ? view.chain.executionContractVersion !== 2 : view.chain.executionContractVersion === 2),
		    [views, showHistory]
		  );
		  const initialCollapsed = new Set(visibleViews.slice(1).map((view) => view.chain.id));
		  const collapsedChainIds = collapsed ?? initialCollapsed;
		  const runAction = async (action) => {
		    try {
		      return await props.postAction(action);
		    } catch (error) {
		      const a = action;
		      setFailedAction(a.type === "continue" || a.type === "comment" ? null : { taskId: a.taskId ?? "", action });
		      throw error;
		    }
		  };
		  const toggleFilter = (f) => {
		    setStatusFilter((current) => {
		      const next = new Set(current);
		      if (next.has(f)) next.delete(f);
		      else next.add(f);
		      return next;
		    });
		  };
		  const toggleChain = (chainId) => {
		    setCollapsed((current) => {
		      const next = new Set(current ?? initialCollapsed);
		      if (next.has(chainId)) next.delete(chainId);
		      else next.add(chainId);
		      return next;
		    });
		  };
		  if (!board) {
		    return /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("div", { className: "dsh-kb-loading", children: "\u52A0\u8F7D\u770B\u677F\u2026" });
		  }
		  const selectedView = selectedId ? views.flatMap((v) => v.tasks).find((v) => v.task.id === selectedId) ?? null : null;
		  if (selectedView) {
		    const task = selectedView.task;
		    const chain = board.chains.get(task.chainId);
		    const chainView = views.find((v) => v.chain.id === task.chainId);
		    const specCard = chain.specCardId ? board.specCards.get(chain.specCardId) ?? null : null;
		    const handoff = board.handoffs.get(task.id) ?? null;
		    const parentHandoffs = task.parents.map((id) => board.handoffs.get(id)).filter((h) => h !== void 0);
		    const parentTasks = task.parents.map((id) => board.tasks.get(id)).filter((t) => t !== void 0);
		    const chainTasks = chainView?.tasks ?? [];
		    const selectedIndex = chainTasks.findIndex((v) => v.task.id === task.id);
		    const related = chainTasks.filter((v) => v.related).map((v) => v.task);
		    const upstream = related.filter((t) => chainTasks.findIndex((v) => v.task.id === t.id) < selectedIndex);
		    const downstream = related.filter((t) => chainTasks.findIndex((v) => v.task.id === t.id) > selectedIndex);
		    const unreadCount = board.events.filter((e) => e.taskId === task.id && e.seq > (detailOpenedSeq.current ?? props.snapshot.lastSeq)).length;
		    const continueAction = selectedView.runtime.actions.find((action) => action.kind === "continue") ?? null;
		    const rotateSessionAction = selectedView.runtime.actions.find((action) => action.kind === "rotate-session") ?? null;
		    return /* @__PURE__ */ (0, import_jsx_runtime7.jsx)(
		      TaskDrawer,
		      {
		        dispositions: selectedView.runtime.actions.find((action) => action.kind === "disposition")?.dispositions ?? [],
		        continueAction,
		        rotateSessionAction,
		        runtime: selectedView.runtime,
		        chainProgress: chainView?.progressLabel ?? null,
		        decision: selectedView.decision,
		        chainDecision: chainView?.decision ?? null,
		        waiting: selectedView.waiting,
		        task,
		        chain,
		        events: board.events,
		        handoff,
		        parentHandoffs,
		        parentTasks,
		        specCard,
		        upstream,
		        downstream,
		        unreadCount,
		        actionError: props.snapshot.actionError,
		        readOnly: task.status === "archived" || chain.executionContractVersion !== 2,
		        onRetry: failedAction && failedAction.taskId === task.id ? () => void runAction(failedAction.action) : void 0,
		        onComment: (body) => runAction({ type: "comment", taskId: task.id, body }),
		        onAction: (action) => runAction(action),
		        onClose: () => {
		          if (history.state?.kanbanTaskId === selectedId) history.back();
		          else setSelectedId(null);
		        }
		      },
		      JSON.stringify([task.id, task.blockedEpochId, continueAction?.interruptionId])
		    );
		  }
		  const openTask = (taskId) => {
		    detailOpenedSeq.current = props.snapshot.lastSeq;
		    saved.current = { collapsed: [...collapsedChainIds], scrollTop: listRef.current?.scrollTop ?? 0 };
		    history.pushState({ ...history.state, kanbanTaskId: taskId }, "");
		    setSelectedId(taskId);
		  };
		  return /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("div", { className: "dsh-kb-tab-body", ref: listRef, onScroll: (event) => {
		    if (props.viewState) props.viewState.scrollTop = event.currentTarget.scrollTop;
		  }, children: [
		    /* @__PURE__ */ (0, import_jsx_runtime7.jsxs)("div", { className: "dsh-kb-toolbar", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("button", { type: "button", className: "dsh-kb-filter", "aria-pressed": showHistory, onClick: () => setShowHistory((value) => !value), children: showHistory ? "\u8FD4\u56DE V2 \u9700\u6C42\u94FE" : "\u5386\u53F2\u94FE" }),
		      /* @__PURE__ */ (0, import_jsx_runtime7.jsx)(
		        "input",
		        {
		          "aria-label": "\u641C\u7D22\u94FE\u8DEF",
		          value: query,
		          onChange: (e) => setQuery(e.target.value),
		          placeholder: "\u641C\u7D22\u94FE\u8DEF/\u4EFB\u52A1"
		        }
		      )
		    ] }),
		    showHistory && ![...board.chains.values()].some((chain) => chain.executionContractVersion !== 2) ? /* @__PURE__ */ (0, import_jsx_runtime7.jsx)("div", { className: "dsh-kb-empty", role: "status", children: "\u6682\u65E0\u5386\u53F2\u9700\u6C42\u94FE" }) : /* @__PURE__ */ (0, import_jsx_runtime7.jsx)(
		      WorkflowRail,
		      {
		        chains: visibleViews,
		        collapsedChainIds,
		        query,
		        statusFilter,
		        onToggleFilter: toggleFilter,
		        onToggleChain: toggleChain,
		        onOpenTask: openTask,
		        onOpenView: props.onOpenView,
		        onConfirmAudit: (chainId) => void runAction({ type: "confirm-audit", chainId }),
		        onRenameChain: (chainId, title) => void runAction({ type: "rename", chainId, title }),
		        onReopenChain: (chainId, reason) => props.postAction({ type: "reopen-chain", chainId, reason }).then(() => void 0),
		        onSaveAcceptanceDraft: (chainId, round, candidateDigest, notes, results, issues) => props.postAction({
		          type: "acceptance-draft",
		          chainId,
		          round,
		          candidateDigest,
		          notes: [notes],
		          issues: issues ?? [],
		          // The per-scenario judgement is the human's own. The service
		          // normalizes it against the approved candidate, so an unknown ref is
		          // dropped and an unjudged scenario stays pending.
		          results: results ?? []
		        }).then(() => void 0),
		        onSubmitAcceptanceIssues: (chainId, round, candidateDigest, issues) => props.postAction({
		          type: "acceptance-submit",
		          chainId,
		          round,
		          candidateDigest,
		          issues
		        }).then(() => void 0),
		        onAcceptDelivery: (chainId, round, candidateDigest, results) => props.postAction({
		          type: "acceptance-pass",
		          chainId,
		          round,
		          candidateDigest,
		          // The accepted results are the human's own recorded judgement — the
		          // board never marks a scenario passed on its own. A scenario the
		          // human did not judge stays pending, and the service refuses the
		          // acceptance while a mandatory scenario is not passed.
		          results: results ?? [],
		          // The confirmation the trusted human channel issued for this exact
		          // candidate. Without it the acceptance is refused: the board
		          // cannot prove a human on its own.
		          confirmation: (props.snapshot.board?.acceptances?.confirmations?.get(chainId) ?? []).find((entry) => entry.round === round && entry.candidateDigest === candidateDigest)?.confirmation ?? ""
		        }).then(() => void 0),
		        onDeleteChain: async (chainId) => {
		          await props.postAction({ type: "delete", chainId });
		          await props.onResync?.();
		        }
		      }
		    )
		  ] });
		}

		// client/ConnectionBanner.tsx
		var import_jsx_runtime8 = require("react/jsx-runtime");
		function ConnectionBanner(props) {
		  if (props.connection === "ready") return null;
		  const label = props.connection === "loading" ? "\u6B63\u5728\u52A0\u8F7D" : props.connection === "reconnecting" ? "\u6B63\u5728\u91CD\u8FDE" : "\u8FDE\u63A5\u9519\u8BEF";
		  return /* @__PURE__ */ (0, import_jsx_runtime8.jsxs)("div", { className: `dsh-kb-banner dsh-kb-banner--${props.connection}`, role: "status", children: [
		    label,
		    props.connection === "error" && props.lastSuccessAt ? ` \xB7 \u6700\u540E\u6210\u529F ${new Date(props.lastSuccessAt).toLocaleTimeString()}` : "",
		    props.connection === "error" && /* @__PURE__ */ (0, import_jsx_runtime8.jsx)("button", { type: "button", className: "dsh-kb-banner__retry", onClick: props.onRetry, children: "\u91CD\u8BD5" })
		  ] });
		}

		// client/KanbanTab.tsx
		var import_jsx_runtime9 = require("react/jsx-runtime");
		var viewStates = /* @__PURE__ */ new WeakMap();
		function createBoardConnectionScope(generation) {
		  let current = generation.getSnapshot();
		  let store;
		  let users = 0;
		  const unsubscribe = generation.subscribe(() => {
		    const next = generation.getSnapshot();
		    if (next !== current) {
		      store?.stop();
		      store = void 0;
		      users = 0;
		      current = next;
		    }
		  });
		  return {
		    generation,
		    storeFor(value) {
		      if (!value || value !== current || value !== generation.getSnapshot()) return void 0;
		      return store ?? (store = createBoardStore());
		    },
		    attach(value) {
		      if (value !== store) return () => {
		      };
		      users++;
		      if (users === 1) void value.start();
		      return () => {
		        if (value !== store) return;
		        users--;
		        if (users === 0) value.stop();
		      };
		    },
		    dispose() {
		      unsubscribe();
		      store?.stop();
		      store = void 0;
		      users = 0;
		      current = void 0;
		    }
		  };
		}
		function createConnectionScopedKanbanTab(scope) {
		  return function ConnectionScopedKanbanTab(props) {
		    const generation = (0, import_react8.useSyncExternalStore)(scope.generation.subscribe, scope.generation.getSnapshot, scope.generation.getSnapshot);
		    const store = scope.storeFor(generation);
		    if (!store) return /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { className: "dsh-kb-loading", role: "status", children: "\u7B49\u5F85\u8FDE\u63A5\u2026" });
		    return /* @__PURE__ */ (0, import_jsx_runtime9.jsx)(KanbanTab, { store, openView: props.openView, attachStore: scope.attach });
		  };
		}
		function KanbanTab(props = {}) {
		  const own = (0, import_react8.useMemo)(() => props.store ?? createBoardStore(), [props.store]);
		  const viewState = (0, import_react8.useMemo)(() => {
		    const current = viewStates.get(own) ?? createBoardViewState();
		    viewStates.set(own, current);
		    return current;
		  }, [own]);
		  const snapshot = useKanbanBoard(own);
		  (0, import_react8.useEffect)(() => {
		    if (props.attachStore) return props.attachStore(own);
		    if (props.store) return;
		    void own.start();
		    return () => own.stop();
		  }, [own, props.store, props.attachStore]);
		  return /* @__PURE__ */ (0, import_jsx_runtime9.jsxs)("div", { className: "dsh-kb-tab", role: "region", "aria-label": "\u770B\u677F", children: [
		    /* @__PURE__ */ (0, import_jsx_runtime9.jsx)(ConnectionBanner, { connection: snapshot.connection, lastSuccessAt: snapshot.lastSuccessAt, onRetry: () => void own.retry() }),
		    snapshot.board ? /* @__PURE__ */ (0, import_jsx_runtime9.jsx)(KanbanBoard, { snapshot, viewState, onOpenView: props.openView, postAction: (action) => own.postAction(action), onResync: () => own.retry() }) : /* @__PURE__ */ (0, import_jsx_runtime9.jsx)("div", { className: "dsh-kb-loading", children: "\u52A0\u8F7D\u770B\u677F\u2026" })
		  ] });
		}

		// client/ConfigSection.tsx
		var import_react10 = require("react");

		// client/config-store.ts
		var SWARM_CONFIG_NS = "swarm-config";
		function createConfigStore(fetchImpl) {
		  let state = { effective: { wikiVault: { baseUrl: "", pagePrefix: "" }, roles: { models: {} }, chainFallback: { provider: "", model: "", reasoningEffort: "high" }, reviewEngine: { mode: "delegate", managed: { provider: "", model: "" } }, imDelivery: { fallbackBotId: "" } }, sources: {}, catalog: { providers: [], models: {} }, ocrStatus: null, install: { phase: "idle", log: "" }, saving: false, error: null };
		  const listeners = /* @__PURE__ */ new Set();
		  const setState = (patch) => {
		    state = { ...state, ...patch };
		    for (const l of [...listeners]) l();
		  };
		  const get = () => state;
		  const subscribe = (listener) => {
		    listeners.add(listener);
		    return () => {
		      listeners.delete(listener);
		    };
		  };
		  const load = async () => {
		    const [cfg, cat] = await Promise.all([
		      fetchImpl("/kanban/config").then((r) => r.json()),
		      fetchImpl("/kanban/llm-catalog").then((r) => r.json())
		    ]);
		    setState({ effective: cfg.effective, sources: cfg.sources, catalog: cat });
		  };
		  const save = async (snap) => {
		    setState({ saving: true, error: null });
		    try {
		      const r = await fetchImpl("/kanban/config", {
		        method: "PUT",
		        headers: { "Content-Type": "application/json" },
		        body: JSON.stringify(snap)
		      });
		      const d = await r.json();
		      if (!r.ok) {
		        setState({ error: (d.fields ?? []).join(", ") || "save failed" });
		        return false;
		      }
		      setState({ effective: d.effective, sources: d.sources });
		      return true;
		    } catch (e) {
		      setState({ error: String(e) });
		      return false;
		    } finally {
		      setState({ saving: false });
		    }
		  };
		  const loadOcrStatus = async () => {
		    try {
		      const r = await fetchImpl("/kanban/ocr/status");
		      if (!r.ok) {
		        setState({ ocrStatus: null });
		        return;
		      }
		      setState({ ocrStatus: await r.json() });
		    } catch {
		      setState({ ocrStatus: null });
		    }
		  };
		  const startInstall = async () => {
		    setState({ install: { phase: "running", log: "" } });
		    try {
		      const r = await fetchImpl("/kanban/ocr/install", { method: "POST" });
		      if (!r.ok && r.status !== 409) setState({ install: { phase: "failed", log: "POST /kanban/ocr/install \u2192 " + r.status } });
		    } catch (e) {
		      setState({ install: { phase: "failed", log: String(e) } });
		    }
		  };
		  const cancelInstall = async () => fetchImpl("/kanban/ocr/install/cancel", { method: "POST" }).then((x) => x.json());
		  const loadInstallState = async () => {
		    try {
		      const r = await fetchImpl("/kanban/ocr/install/state").then((x) => x.json());
		      const phase = r.running ? "running" : r.result === "ok" ? "done" : r.result === "failed" ? "failed" : r.result === "cancelled" ? "cancelled" : "idle";
		      setState({ install: { phase, log: String(r.log ?? "") } });
		      if (phase === "done") await loadOcrStatus();
		    } catch {
		    }
		  };
		  const wireOcr = async (provider, model) => {
		    try {
		      const r = await fetchImpl("/kanban/ocr/wire", {
		        method: "POST",
		        headers: { "Content-Type": "application/json" },
		        body: JSON.stringify({ provider, model })
		      });
		      const d = await r.json().catch(() => ({}));
		      return { ok: Boolean(d.ok), log: String(d.log ?? "") };
		    } catch (e) {
		      return { ok: false, log: String(e) };
		    }
		  };
		  return { get, subscribe, load, save, loadOcrStatus, startInstall, cancelInstall, loadInstallState, wireOcr };
		}

		// client/ConfigSelect.tsx
		var import_react9 = require("react");
		var import_jsx_runtime10 = require("react/jsx-runtime");
		function ConfigSelect({ value, options, placeholder, onChange, onCommit, disabled }) {
		  const [open, setOpen] = (0, import_react9.useState)(false);
		  const rootRef = (0, import_react9.useRef)(null);
		  (0, import_react9.useEffect)(() => {
		    if (!open) return;
		    const onDocDown = (e) => {
		      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
		    };
		    const onKey = (e) => {
		      if (e.key === "Escape") setOpen(false);
		    };
		    document.addEventListener("mousedown", onDocDown);
		    document.addEventListener("keydown", onKey);
		    return () => {
		      document.removeEventListener("mousedown", onDocDown);
		      document.removeEventListener("keydown", onKey);
		    };
		  }, [open]);
		  const current = options.find((o) => o.value === value);
		  return /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)("div", { className: "dsh-kb-config__select", ref: rootRef, children: [
		    /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)(
		      "button",
		      {
		        type: "button",
		        className: "dsh-kb-config__select-trigger",
		        "aria-haspopup": "listbox",
		        "aria-expanded": open,
		        disabled,
		        title: current?.label ?? placeholder,
		        onClick: () => setOpen((v) => !v),
		        children: [
		          /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { className: current ? void 0 : "dsh-kb-config__select-placeholder", children: current?.label ?? placeholder }),
		          /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { className: "dsh-kb-config__select-chevron", "aria-hidden": "true", children: /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("svg", { width: "12", height: "12", viewBox: "0 0 16 16", children: /* @__PURE__ */ (0, import_jsx_runtime10.jsx)(
		            "path",
		            {
		              d: "M6 3.5 10.5 8 6 12.5",
		              fill: "none",
		              stroke: "currentColor",
		              strokeWidth: "1.5",
		              strokeLinecap: "round",
		              strokeLinejoin: "round"
		            }
		          ) }) })
		        ]
		      }
		    ),
		    open && /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("ul", { className: "dsh-kb-config__menu", role: "listbox", children: options.map((o) => /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("li", { children: /* @__PURE__ */ (0, import_jsx_runtime10.jsxs)(
		      "button",
		      {
		        type: "button",
		        role: "option",
		        "aria-selected": o.value === value,
		        className: "dsh-kb-config__option",
		        "data-selected": o.value === value || void 0,
		        onClick: () => {
		          onChange(o.value);
		          setOpen(false);
		          onCommit?.();
		        },
		        children: [
		          /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { children: o.label }),
		          o.value === value && /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("span", { className: "dsh-kb-config__option-check", "aria-hidden": "true", children: /* @__PURE__ */ (0, import_jsx_runtime10.jsx)("svg", { width: "14", height: "14", viewBox: "0 0 16 16", children: /* @__PURE__ */ (0, import_jsx_runtime10.jsx)(
		            "path",
		            {
		              d: "M3 8.5 6.5 12 13 4.5",
		              fill: "none",
		              stroke: "currentColor",
		              strokeWidth: "1.5",
		              strokeLinecap: "round",
		              strokeLinejoin: "round"
		            }
		          ) }) })
		        ]
		      }
		    ) }, o.value || "__empty__")) })
		  ] });
		}

		// client/ConfigSection.tsx
		var import_jsx_runtime11 = require("react/jsx-runtime");
		var ROLES = ["v", "p", "w", "d", "pt", "dt"];
		var MAX_FALLBACKS = 2;
		var ROLE_NAMES = {
		  v: "\u770B\u677F\u7F16\u6392\u5B98\uFF08V\uFF09",
		  p: "\u89C4\u5212\u5B98\uFF08P\uFF09",
		  w: "\u77E5\u8BC6\u5B98\uFF08W\uFF09",
		  d: "\u5168\u6808\u5F00\u53D1\u5B98\uFF08D\uFF09",
		  pt: "\u8BA1\u5212\u5BA1\u67E5\u5B98\uFF08PT\uFF09",
		  dt: "\u4EA4\u4ED8\u8BC4\u5BA1\u5B98\uFF08DT\uFF09"
		};
		function ocrBanner(ocr, installing) {
		  if (installing) return null;
		  if (ocr === null) return "ocr \u72B6\u6001\u672A\u77E5\u2014\u2014\u59D4\u6258/\u6258\u7BA1\u8BC4\u5BA1\u53EF\u80FD\u4E0D\u53EF\u7528";
		  if (!ocr.installed) return "ocr \u672A\u5B89\u88C5\u2014\u2014\u59D4\u6258/\u6258\u7BA1\u8BC4\u5BA1\u5747\u4E0D\u53EF\u7528";
		  return null;
		}
		function ConfigSection({ fetchImpl }) {
		  const storeRef = (0, import_react10.useRef)(null);
		  if (!storeRef.current) storeRef.current = createConfigStore(fetchImpl ?? ((...args) => fetch(...args)));
		  const store = storeRef.current;
		  const state = (0, import_react10.useSyncExternalStore)(store.subscribe, store.get);
		  const [draft, setDraft] = (0, import_react10.useState)(null);
		  const [wireResult, setWireResult] = (0, import_react10.useState)(null);
		  const [openRole, setOpenRole] = (0, import_react10.useState)(void 0);
		  (0, import_react10.useEffect)(() => {
		    void store.load().then(() => setDraft(store.get().effective));
		    void store.loadOcrStatus();
		  }, [store]);
		  const installing = state.install.phase === "running";
		  (0, import_react10.useEffect)(() => {
		    if (!installing) return;
		    const tick = () => {
		      void store.loadInstallState();
		    };
		    tick();
		    const timer = setInterval(tick, 1500);
		    return () => clearInterval(timer);
		  }, [store, installing]);
		  if (!draft) return /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("div", { className: "dsh-kb-config", children: "\u52A0\u8F7D\u4E2D\u2026" });
		  const commit = (next) => {
		    setDraft(next);
		    void store.save(next);
		  };
		  const roleEntry = (r) => draft.roles.models[r] ?? { provider: "", model: "", reasoningEffort: "", fallbacks: [] };
		  const setModel = (r, patch) => {
		    commit({ ...draft, roles: { models: { ...draft.roles.models, [r]: { ...roleEntry(r), ...patch } } } });
		  };
		  const setFallback = (r, idx, patch) => {
		    const fbs = [...roleEntry(r).fallbacks];
		    const cur = fbs[idx] ?? { provider: "", model: "", reasoningEffort: "" };
		    fbs[idx] = { ...cur, ...patch };
		    setModel(r, { fallbacks: fbs });
		  };
		  const addFallback = (r) => {
		    const fbs = roleEntry(r).fallbacks;
		    if (fbs.length >= MAX_FALLBACKS) return;
		    setModel(r, { fallbacks: [...fbs, { provider: "", model: "", reasoningEffort: "" }] });
		  };
		  const removeFallback = (r, idx) => {
		    setModel(r, { fallbacks: roleEntry(r).fallbacks.filter((_, i) => i !== idx) });
		  };
		  const copyChainToAll = (r) => {
		    const src = roleEntry(r);
		    if (!(src.provider && src.model)) return;
		    const models = { ...draft.roles.models };
		    for (const o of ROLES) {
		      if (o === r) continue;
		      models[o] = { provider: src.provider, model: src.model, reasoningEffort: src.reasoningEffort, fallbacks: src.fallbacks.map((f) => ({ ...f })) };
		    }
		    commit({ ...draft, roles: { models } });
		  };
		  const commitReviewEngine = (mode, managed) => {
		    commit({ ...draft, reviewEngine: { mode, managed } });
		  };
		  const onBlur = () => {
		    void store.save(draft);
		  };
		  const chainField = (label, value, placeholder, options, onPick) => /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("label", { className: "dsh-kb-config__field", children: [
		    /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__field-label", children: label }),
		    /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(ConfigSelect, { value, placeholder, options, onChange: onPick })
		  ] });
		  const chainSummary = (m) => {
		    if (!(m.provider && m.model)) return "\u672A\u914D\u7F6E";
		    const n = (m.fallbacks ?? []).filter((f) => f.provider && f.model).length;
		    return `${m.provider} / ${m.model}` + (n ? ` \xB7 ${n} \u964D\u7EA7` : "");
		  };
		  const providerOptions = state.catalog.providers.map((p) => ({ value: p.id, label: p.name }));
		  const expandedRole = openRole === void 0 ? ROLES.find((x) => {
		    const e = draft.roles.models[x];
		    return Boolean(e?.provider && e?.model);
		  }) ?? null : openRole;
		  const ocr = state.ocrStatus;
		  const banner = ocrBanner(ocr, installing);
		  const ocrBlocked = installing || ocr === null || !ocr.installed;
		  const re = draft.reviewEngine;
		  const managedFieldsEnabled = !ocrBlocked && re.mode === "managed";
		  const cf = draft.chainFallback ?? { provider: "", model: "", reasoningEffort: "high" };
		  return /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("div", { className: "dsh-kb-config", children: [
		    /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("section", { className: "dsh-kb-config__card", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("h3", { children: "\u77E5\u8BC6\u5E93" }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("label", { className: "dsh-kb-config__label", children: "baseUrl" }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(
		        "input",
		        {
		          value: draft.wikiVault.baseUrl,
		          onBlur,
		          onChange: (e) => setDraft({ ...draft, wikiVault: { ...draft.wikiVault, baseUrl: e.target.value } })
		        }
		      ),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__help", children: "llm-wiki \u77E5\u8BC6\u5E93\u5916\u94FE HTTP \u5730\u5740\uFF08\u5982 http://kb.example.local:3000\uFF09\uFF1B\u7559\u7A7A\u5219\u4F7F\u7528\u672C\u5730 llm-wiki \u515C\u5E95" }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("label", { className: "dsh-kb-config__label", children: "pagePrefix" }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(
		        "input",
		        {
		          value: draft.wikiVault.pagePrefix,
		          onBlur,
		          onChange: (e) => setDraft({ ...draft, wikiVault: { ...draft.wikiVault, pagePrefix: e.target.value } })
		        }
		      ),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__help", children: "llm-wiki \u9875\u9762\u8DEF\u5F84\u524D\u7F00\uFF08\u5982 projects/\uFF09" })
		    ] }),
		    /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("section", { className: "dsh-kb-config__card", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("h3", { children: "\u6A21\u578B\u94FE" }),
		      ROLES.map((r) => {
		        const m = roleEntry(r);
		        const fbs = m.fallbacks ?? [];
		        const configured = Boolean(m.provider && m.model);
		        const open = expandedRole === r;
		        const providerModels = state.catalog.models[m.provider] ?? [];
		        const efforts = providerModels.find((x) => x.id === m.model)?.efforts ?? [];
		        return /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("div", { className: "dsh-kb-config__role-block", children: [
		          /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)(
		            "button",
		            {
		              type: "button",
		              className: "dsh-kb-config__role-head",
		              "aria-expanded": open,
		              onClick: () => setOpenRole(open ? null : r),
		              children: [
		                /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__chevron" + (open ? " dsh-kb-config__chevron--open" : ""), "aria-hidden": "true", children: /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("svg", { width: "14", height: "14", viewBox: "0 0 16 16", children: /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(
		                  "path",
		                  {
		                    d: "M6 3.5 10.5 8 6 12.5",
		                    fill: "none",
		                    stroke: "currentColor",
		                    strokeWidth: "1.5",
		                    strokeLinecap: "round",
		                    strokeLinejoin: "round"
		                  }
		                ) }) }),
		                /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("strong", { children: ROLE_NAMES[r] }),
		                !open && /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__role-summary", children: chainSummary(m) })
		              ]
		            }
		          ),
		          open && /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("div", { className: "dsh-kb-config__role-body", children: [
		            /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__group-label", children: "\u4E3B\u6A21\u578B" }),
		            chainField(
		              "\u4F9B\u5E94\u5546",
		              m.provider,
		              "\u9009\u62E9 provider",
		              providerOptions,
		              (v) => {
		                if (v !== m.provider) setModel(r, { provider: v, model: "", reasoningEffort: "" });
		              }
		            ),
		            chainField(
		              "\u6A21\u578B",
		              m.model,
		              "\u9009\u62E9\u6A21\u578B",
		              providerModels.map((x) => ({ value: x.id, label: x.name })),
		              (v) => {
		                if (v !== m.model) setModel(r, { model: v, reasoningEffort: "" });
		              }
		            ),
		            chainField(
		              "\u601D\u8003\u7B49\u7EA7",
		              m.reasoningEffort,
		              "\u8DDF\u968F\u9ED8\u8BA4",
		              efforts.map((x) => ({ value: x.id, label: x.name })),
		              (v) => {
		                if (v !== m.reasoningEffort) setModel(r, { reasoningEffort: v });
		              }
		            ),
		            /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__group-label", children: "\u964D\u7EA7\uFF08\u6700\u591A 2 \u4E2A\uFF0C\u987A\u5E8F = \u5207\u6362\u4F18\u5148\u5E8F\uFF09" }),
		            fbs.map((f, i) => {
		              const fProviderModels = state.catalog.models[f.provider] ?? [];
		              const fEfforts = fProviderModels.find((x) => x.id === f.model)?.efforts ?? [];
		              return /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("div", { className: "dsh-kb-config__fb-group", children: [
		                /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("div", { className: "dsh-kb-config__fb-head", children: [
		                  /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("span", { className: "dsh-kb-config__fb-title", children: [
		                    "\u964D\u7EA7 ",
		                    i + 1
		                  ] }),
		                  /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(
		                    "button",
		                    {
		                      type: "button",
		                      className: "dsh-kb-config__row-btn",
		                      title: "\u5220\u9664\u8BE5\u964D\u7EA7\u5019\u9009",
		                      onClick: () => removeFallback(r, i),
		                      children: "\u5220\u9664"
		                    }
		                  )
		                ] }),
		                chainField(
		                  "\u4F9B\u5E94\u5546",
		                  f.provider,
		                  "\u9009\u62E9 provider",
		                  providerOptions,
		                  (v) => {
		                    if (v !== f.provider) setFallback(r, i, { provider: v, model: "", reasoningEffort: "" });
		                  }
		                ),
		                chainField(
		                  "\u6A21\u578B",
		                  f.model,
		                  "\u9009\u62E9\u6A21\u578B",
		                  fProviderModels.map((x) => ({ value: x.id, label: x.name })),
		                  (v) => {
		                    if (v !== f.model) setFallback(r, i, { model: v, reasoningEffort: "" });
		                  }
		                ),
		                chainField(
		                  "\u601D\u8003\u7B49\u7EA7",
		                  f.reasoningEffort,
		                  "\u8DDF\u968F\u9ED8\u8BA4",
		                  fEfforts.map((x) => ({ value: x.id, label: x.name })),
		                  (v) => {
		                    if (v !== f.reasoningEffort) setFallback(r, i, { reasoningEffort: v });
		                  }
		                )
		              ] }, i);
		            }),
		            /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("div", { className: "dsh-kb-config__role-actions", children: [
		              fbs.length < MAX_FALLBACKS && /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(
		                "button",
		                {
		                  type: "button",
		                  className: "dsh-kb-config__row-btn",
		                  disabled: !configured,
		                  title: configured ? "\u8FFD\u52A0\u4E00\u4E2A\u964D\u7EA7\u5019\u9009" : "\u5148\u9009\u597D\u4E3B\u6A21\u578B\uFF08provider+\u6A21\u578B\uFF09\u518D\u8FFD\u52A0\u964D\u7EA7",
		                  onClick: () => addFallback(r),
		                  children: "+ \u964D\u7EA7"
		                }
		              ),
		              /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(
		                "button",
		                {
		                  type: "button",
		                  className: "dsh-kb-config__row-btn",
		                  disabled: !configured,
		                  title: "\u628A\u8BE5\u89D2\u8272\u7684\u4E3B\u6A21\u578B+\u964D\u7EA7\u94FE\u6574\u4F53\u590D\u5236\u5230\u5176\u4F59\u89D2\u8272",
		                  onClick: () => copyChainToAll(r),
		                  children: "\u590D\u5236\u672C\u94FE\u5230\u5168\u90E8\u89D2\u8272"
		                }
		              )
		            ] })
		          ] })
		        ] }, r);
		      }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("div", { className: "dsh-kb-config__role dsh-kb-config__role--official", children: [
		        /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__badge", children: "\u5B98\u65B9\u515C\u5E95" }),
		        cf.provider && cf.model ? /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("span", { children: [
		          cf.provider,
		          " / ",
		          cf.model,
		          "\uFF08reasoningEffort=",
		          cf.reasoningEffort,
		          "\uFF09"
		        ] }) : /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__muted", children: "\u672A\u914D\u7F6E\u2014\u2014\u89D2\u8272\u94FE\u5168\u7A7A\u65F6\u8D70\u5BBF\u4E3B\u9ED8\u8BA4\u6A21\u578B" })
		      ] }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__help", children: "\u6D3E\u53D1\u987A\u5E8F\uFF1A\u4E3B\u6A21\u578B \u2192 \u964D\u7EA7\uFF08\u987A\u5E8F=\u4F18\u5148\u5E8F\uFF0C\u6700\u591A 2 \u4E2A\uFF09\u2192 \u5B98\u65B9\u515C\u5E95\uFF08\u6052\u57AB\u94FE\u5C3E\uFF09\u2192 \u5BBF\u4E3B\u9ED8\u8BA4\u6A21\u578B\uFF1B\u5019\u9009\u4E0D\u53EF\u7528\uFF08\u542B\u5B98\u65B9\u8D26\u53F7\u672A\u767B\u5F55\uFF09\u9759\u9ED8\u5207\u6362\u5E76\u7559 [model-fallback] \u8BC4\u8BBA" })
		    ] }),
		    /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("section", { className: "dsh-kb-config__card", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("h3", { children: "\u8BC4\u5BA1\u5F15\u64CE\uFF08ocr\uFF09" }),
		      installing && /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("div", { className: "dsh-kb-config__installing", children: [
		        /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__installing-spinner", "aria-hidden": "true" }),
		        /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { children: "\u6B63\u5728\u5B89\u88C5 ocr\u2026\uFF08npm \u5168\u5C40\u5B89\u88C5\uFF0C\u7EA6 1-2 \u5206\u949F\uFF09" }),
		        /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("button", { type: "button", onClick: () => {
		          void store.cancelInstall();
		        }, children: "\u53D6\u6D88" })
		      ] }),
		      banner && /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("div", { className: "dsh-kb-config__error", role: "alert", children: banner }),
		      state.install.phase === "failed" && /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("div", { className: "dsh-kb-config__error", children: [
		        "\u5B89\u88C5\u5931\u8D25\uFF1A",
		        state.install.log.slice(0, 200) || "npm \u5168\u5C40\u5B89\u88C5\u672A\u6210\u529F\uFF0C\u53EF\u91CD\u8BD5"
		      ] }),
		      state.install.phase === "cancelled" && /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("div", { className: "dsh-kb-config__error", children: "\u5B89\u88C5\u5DF2\u53D6\u6D88\uFF0C\u53EF\u91CD\u65B0\u53D1\u8D77" }),
		      ocr?.installed && /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("div", { className: "dsh-kb-config__ocr-ok", children: [
		        "\u2713 ocr ",
		        ocr.version,
		        " \u5DF2\u5B89\u88C5"
		      ] }),
		      !installing && (!ocr || !ocr.installed) && /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("button", { type: "button", onClick: () => {
		        void store.startInstall();
		      }, children: "\u5B89\u88C5 ocr" }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("label", { className: "dsh-kb-config__label", children: "\u8BC4\u5BA1\u6A21\u5F0F" }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(
		        ConfigSelect,
		        {
		          value: re.mode,
		          disabled: ocrBlocked,
		          placeholder: "\u9009\u62E9\u8BC4\u5BA1\u6A21\u5F0F",
		          options: [
		            { value: "delegate", label: "\u59D4\u6258\uFF08DT \u81EA\u5DF1\u7684\u6A21\u578B\u8BC4\u5BA1\uFF0C\u96F6 key\uFF09" },
		            { value: "managed", label: "\u6258\u7BA1\uFF08ocr \u7528\u4E0B\u9009\u6A21\u578B\u8BC4\u5BA1\uFF09" }
		          ],
		          onChange: (v) => {
		            if (v !== re.mode) commitReviewEngine(v, re.managed);
		          }
		        }
		      ),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__src", children: state.sources["reviewEngine.mode"] === "override" ? "\u5DF2\u8986\u76D6" : "\u7EE7\u627F" }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("label", { className: "dsh-kb-config__label", children: "\u63D0\u4F9B\u65B9" }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(
		        ConfigSelect,
		        {
		          value: re.managed.provider,
		          disabled: !managedFieldsEnabled,
		          placeholder: "\u9009\u62E9\u63D0\u4F9B\u65B9",
		          options: state.catalog.providers.map((p) => ({ value: p.id, label: p.name })),
		          onChange: (v) => {
		            if (v !== re.managed.provider) commitReviewEngine(re.mode, { provider: v, model: "" });
		          }
		        }
		      ),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("label", { className: "dsh-kb-config__label", children: "\u6A21\u578B" }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(
		        ConfigSelect,
		        {
		          value: re.managed.model,
		          disabled: !managedFieldsEnabled,
		          placeholder: "\u9009\u62E9\u6A21\u578B",
		          options: (state.catalog.models[re.managed.provider] ?? []).map((x) => ({ value: x.id, label: x.name })),
		          onChange: (v) => {
		            if (v !== re.managed.model) commitReviewEngine(re.mode, { ...re.managed, model: v });
		          }
		        }
		      ),
		      ocr?.managedReady === false && re.mode === "managed" && /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("div", { className: "dsh-kb-config__ocr-warn", children: "\u6258\u7BA1\u672A\u5C31\u7EEA\uFF1A\u9009\u597D\u63D0\u4F9B\u65B9\u4E0E\u6A21\u578B\u540E\u70B9\u300E\u5E94\u7528\u5230 ocr\u300F\u5199\u5165 ocr \u914D\u7F6E\uFF1B\u4E5F\u53EF\u5728\u7EC8\u7AEF\u624B\u52A8 ocr config provider\uFF08\u59D4\u6258\u6A21\u5F0F\u4E0D\u53D7\u5F71\u54CD\uFF09" }),
		      re.mode === "managed" && re.managed.provider && re.managed.model && /* @__PURE__ */ (0, import_jsx_runtime11.jsx)(
		        "button",
		        {
		          type: "button",
		          disabled: ocrBlocked,
		          onClick: () => {
		            void store.wireOcr(re.managed.provider, re.managed.model).then(setWireResult);
		          },
		          children: "\u5E94\u7528\u5230 ocr"
		        }
		      ),
		      wireResult && /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("div", { className: wireResult.ok ? "dsh-kb-config__ocr-ok" : "dsh-kb-config__error", children: wireResult.ok ? "\u2713 \u5DF2\u5199\u5165 ocr\uFF08dsh-managed\uFF09" : "\u5199\u5165\u5931\u8D25\uFF1A" + wireResult.log.slice(0, 200) }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__help", children: "\u6258\u7BA1\u8BC4\u5BA1\u7531 ocr \u8C03\u7528\u4E0A\u65B9\u9009\u5B9A\u7684\u63D0\u4F9B\u65B9/\u6A21\u578B\u6267\u884C\uFF1B\u63A5\u5165\u70B9\u7531\u7CFB\u7EDF\u81EA\u52A8\u5199\u5165 ocr \u81EA\u5B9A\u4E49\u914D\u7F6E\uFF08dsh-managed\uFF09\uFF0CAPI key \u4ECE dsh \u6A21\u578B\u914D\u7F6E\u89E3\u6790\uFF0C\u4E0D\u5728\u9762\u677F\u660E\u6587\u5C55\u793A" }),
		      /* @__PURE__ */ (0, import_jsx_runtime11.jsxs)("span", { className: "dsh-kb-config__help", children: [
		        "\u5B98\u65B9\u6587\u6863\uFF1A",
		        /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("a", { href: "https://open-codereview.ai/docs/installation", target: "_blank", rel: "noreferrer", children: "\u5B89\u88C5\u6307\u5357" }),
		        " \xB7 ",
		        /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("a", { href: "https://open-codereview.ai/docs/configuration", target: "_blank", rel: "noreferrer", children: "\u6A21\u578B\u914D\u7F6E" }),
		        " \xB7 ",
		        /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("a", { href: "https://open-codereview.ai/docs/delegate", target: "_blank", rel: "noreferrer", children: "\u59D4\u6258\u6A21\u5F0F\u8BF4\u660E" })
		      ] }),
		      ocr?.kbMode === "local" && /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("span", { className: "dsh-kb-config__help", children: "\u672C\u5730\u77E5\u8BC6\u5E93\u6A21\u5F0F\u4E0B\u72EC\u7ACB\u8BC4\u5BA1\u62A5\u544A\u6682\u4E0D\u843D wiki\uFF0C\u8BF7\u76F4\u63A5\u7559\u5B58\u5BF9\u8BDD" })
		    ] }),
		    state.error && /* @__PURE__ */ (0, import_jsx_runtime11.jsx)("div", { className: "dsh-kb-config__error", children: state.error })
		  ] });
		}

		// client/CompletionReceipt.tsx
		var import_react11 = require("react");
		var import_jsx_runtime12 = require("react/jsx-runtime");
		function RoleReceipt({ sessionId, suppliedStore }) {
		  const [dismissedNoticeKey, setDismissedNoticeKey] = (0, import_react11.useState)(null);
		  const [expandedNoticeKey, setExpandedNoticeKey] = (0, import_react11.useState)(null);
		  const store = (0, import_react11.useMemo)(() => suppliedStore ?? createBoardStore(), [sessionId, suppliedStore]);
		  const snapshot = useKanbanBoard(store);
		  (0, import_react11.useEffect)(() => {
		    if (suppliedStore) return;
		    void store.start();
		    return () => store.stop();
		  }, [store, suppliedStore]);
		  const board = snapshot.board;
		  if (!board) return null;
		  const matching = [...board.tasks.values()].filter((task2) => sessionId === `kbn-${task2.id}` || task2.sessionId === sessionId || task2.resumeSessionId === sessionId);
		  if (matching.length !== 1) return null;
		  const task = matching[0];
		  const runtime = buildRuntimeView(board, task);
		  const attention = taskAttentionOf(task, board.events, runtime);
		  const chain = board.chains.get(task.chainId);
		  const chainTasks = [...board.tasks.values()].filter((value) => value.chainId === task.chainId);
		  const chainProgress = chain ? chainProgressLabel(chain, board.events, chainTasks, (value) => value.id === task.id ? runtime : buildRuntimeView(board, value)) : null;
		  const chainLine = chainProgress ? /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)("p", { children: [
		    "\u6574\u94FE\u72B6\u6001\uFF1A",
		    chainProgress
		  ] }) : null;
		  const fallbackChain = {
		    id: task.chainId,
		    title: "",
		    status: "executing",
		    rootTaskId: null,
		    specCardId: null,
		    ownerSessionId: "",
		    workspaceDir: null,
		    createdAt: 0
		  };
		  const waiting = taskWaitingOf(task, chain ?? fallbackChain, board.events, runtime, chainTasks, chainProgress);
		  const waitingLine = /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)(import_jsx_runtime12.Fragment, { children: [
		    /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)("p", { children: [
		      "\u5F53\u524D\u7B49\u5F85\uFF1A",
		      waiting.waitingFor
		    ] }),
		    /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)("p", { children: [
		      "\u4E0B\u4E00\u6B65\uFF1A",
		      waiting.nextStep
		    ] })
		  ] });
		  const acceptance = chain ? chainAcceptanceOf(chain.id, board) : null;
		  const audit = chain ? chainAuditOf(chain.id, board) : null;
		  const chainAttention = chain ? chainAttentionKind(chain, chainTasks, board.events, (value) => value.id === task.id ? runtime : buildRuntimeView(board, value)) : "unknown";
		  const pendingRevisionMap = /* @__PURE__ */ new Map();
		  for (const request of board.contracts?.revisionRequests.values() ?? []) {
		    if (request.chainId !== task.chainId) continue;
		    if (board.contracts?.recoveries.get(`revision:${request.candidate.id}`)?.step !== "requested") continue;
		    const list2 = pendingRevisionMap.get(request.taskId) ?? [];
		    list2.push(request.candidate);
		    pendingRevisionMap.set(request.taskId, list2);
		  }
		  for (const request of pendingRevisionFacts(board, task.chainId)) {
		    if (pendingRevisionMap.has(request.taskId)) continue;
		    pendingRevisionMap.set(request.taskId, [{ id: request.candidateId }]);
		  }
		  const chainDecision = chain && chainProgress ? chainDecisionOf(
		    chain,
		    board.events,
		    chainTasks,
		    chainAttention,
		    chainProgress,
		    null,
		    acceptance,
		    audit,
		    pendingRevisionMap,
		    (value) => value.id === task.id ? runtime : buildRuntimeView(board, value)
		  ) : null;
		  const noticeKey = `${task.id}:${task.status}:${attention.kind}:${attention.reason ?? ""}`;
		  const oneLineReceipt = (kind, icon, title, detail) => {
		    if (dismissedNoticeKey === noticeKey) return null;
		    return /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)("section", { className: `dsh-kb-completion-receipt dsh-kb-completion-receipt--${kind}`, role: "status", "aria-label": "\u4EFB\u52A1\u72B6\u6001", children: [
		      /* @__PURE__ */ (0, import_jsx_runtime12.jsx)("span", { className: "dsh-kb-completion-receipt__icon", "aria-hidden": "true", children: icon }),
		      /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)("span", { className: "dsh-kb-completion-receipt__text", children: [
		        /* @__PURE__ */ (0, import_jsx_runtime12.jsx)("strong", { children: title }),
		        detail ? /* @__PURE__ */ (0, import_jsx_runtime12.jsx)("span", { children: detail }) : null
		      ] }),
		      /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(
		        "button",
		        {
		          type: "button",
		          className: "dsh-kb-completion-receipt__close",
		          "aria-label": "\u5173\u95ED\u63D0\u793A",
		          onClick: () => setDismissedNoticeKey(noticeKey),
		          children: "\xD7"
		        }
		      )
		    ] });
		  };
		  const pendingRevisions2 = pendingRevisionMap.get(task.id) ?? [];
		  const decision = chainDecision ?? (attention.kind === "human-decision" ? taskDecisionOf(task, board.events, attention, runtime, pendingRevisions2) : null);
		  const decisionReceipt = (reason) => {
		    if (dismissedNoticeKey === noticeKey) return null;
		    const expanded = expandedNoticeKey === noticeKey;
		    const bodyId = `dsh-kb-decision-body-${task.id}`;
		    const summary = reason || "\u5F53\u524D\u4EFB\u52A1\u9700\u8981\u4F60\u505A\u51FA\u4E1A\u52A1\u51B3\u5B9A\u3002";
		    return /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)(
		      "section",
		      {
		        className: `dsh-kb-completion-receipt dsh-kb-completion-receipt--decision${expanded ? " dsh-kb-completion-receipt--expanded" : ""}`,
		        role: "status",
		        "aria-label": "\u4EFB\u52A1\u72B6\u6001",
		        children: [
		          /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)("div", { className: "dsh-kb-completion-receipt__row", children: [
		            /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)(
		              "button",
		              {
		                type: "button",
		                className: "dsh-kb-completion-receipt__toggle",
		                "aria-expanded": expanded,
		                "aria-controls": bodyId,
		                "aria-label": expanded ? "\u6536\u8D77\u5F85\u4F60\u51B3\u5B9A\u8BE6\u60C5" : "\u5C55\u5F00\u5F85\u4F60\u51B3\u5B9A\u8BE6\u60C5",
		                onClick: () => setExpandedNoticeKey(expanded ? null : noticeKey),
		                children: [
		                  /* @__PURE__ */ (0, import_jsx_runtime12.jsx)("span", { className: "dsh-kb-completion-receipt__icon", "aria-hidden": "true", children: "!" }),
		                  /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)("span", { className: "dsh-kb-completion-receipt__text", children: [
		                    /* @__PURE__ */ (0, import_jsx_runtime12.jsx)("strong", { children: "\u5F85\u4F60\u51B3\u5B9A" }),
		                    /* @__PURE__ */ (0, import_jsx_runtime12.jsx)("span", { className: "dsh-kb-completion-receipt__summary", children: summary })
		                  ] }),
		                  /* @__PURE__ */ (0, import_jsx_runtime12.jsx)("span", { className: "dsh-kb-completion-receipt__chevron", "aria-hidden": "true", children: expanded ? "\u6536\u8D77" : "\u5C55\u5F00" })
		                ]
		              }
		            ),
		            /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(
		              "button",
		              {
		                type: "button",
		                className: "dsh-kb-completion-receipt__close",
		                "aria-label": "\u5173\u95ED\u63D0\u793A",
		                onClick: () => setDismissedNoticeKey(noticeKey),
		                children: "\xD7"
		              }
		            )
		          ] }),
		          /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)("div", { id: bodyId, className: "dsh-kb-completion-receipt__body", hidden: !expanded, children: [
		            /* @__PURE__ */ (0, import_jsx_runtime12.jsx)("p", { className: "dsh-kb-completion-receipt__reason", children: summary }),
		            decision ? /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(DecisionSummary, { decision, showDiagnostic: true }) : null,
		            /* @__PURE__ */ (0, import_jsx_runtime12.jsxs)("div", { className: "dsh-kb-completion-receipt__meta", children: [
		              chainLine,
		              waitingLine
		            ] })
		          ] })
		        ]
		      }
		    );
		  };
		  if (task.status === "interrupted" && attention.kind === "system") {
		    const manualRecovery = runtime.v2 || runtime.actions.some((action) => action.kind === "continue");
		    return oneLineReceipt(
		      "error",
		      "!",
		      manualRecovery ? "\u4E2D\u65AD" : "\u7CFB\u7EDF\u5904\u7406\u4E2D",
		      manualRecovery ? compactInterruptionReason(attention.reason) : "\u65E0\u9700\u64CD\u4F5C"
		    );
		  }
		  if (task.status === "interrupted" && attention.kind === "paused") {
		    return oneLineReceipt("info", "\u2161", "\u4EFB\u52A1\u5DF2\u6682\u505C");
		  }
		  if ((task.status === "interrupted" || task.status === "blocked" || task.status === "done") && attention.kind === "human-decision") {
		    return decisionReceipt(attention.reason || "\u5F53\u524D\u4EFB\u52A1\u9700\u8981\u4F60\u505A\u51FA\u4E1A\u52A1\u51B3\u5B9A\u3002");
		  }
		  if (task.status === "blocked" && attention.kind === "system") {
		    if (runtime.v2) return oneLineReceipt("error", "!", "\u5DF2\u963B\u585E", waiting.nextStep);
		    return oneLineReceipt("error", "!", "\u7CFB\u7EDF\u5904\u7406\u4E2D", "\u65E0\u9700\u64CD\u4F5C");
		  }
		  if (task.status === "failed") {
		    if (attention.kind === "human-decision") {
		      return decisionReceipt(attention.reason || "\u4EFB\u52A1\u6267\u884C\u5931\u8D25\uFF0C\u9700\u8981\u4F60\u505A\u51FA\u4E1A\u52A1\u51B3\u5B9A\u3002");
		    }
		    return attention.kind === "system" ? oneLineReceipt("error", "!", "\u7CFB\u7EDF\u5904\u7406\u4E2D", "\u65E0\u9700\u64CD\u4F5C") : oneLineReceipt("error", "!", "\u6267\u884C\u5931\u8D25", attention.reason || "\u771F\u5B9E\u98CE\u9669\u5DF2\u8BB0\u5F55");
		  }
		  if (task.status === "done") {
		    return oneLineReceipt("success", "\u2713", "\u5361\u7247\u5DF2\u5B8C\u6210");
		  }
		  return null;
		}
		function CompletionReceipt({ session, store }) {
		  const sessionId = session?.sessionId;
		  if (typeof sessionId !== "string" || !sessionId.startsWith("kbn-t_")) return null;
		  return /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(RoleReceipt, { sessionId, suppliedStore: store }, sessionId);
		}
		function createConnectionScopedCompletionReceipt(scope) {
		  function AttachedReceipt({ session, store }) {
		    (0, import_react11.useEffect)(() => scope.attach(store), [store]);
		    return /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(CompletionReceipt, { session, store });
		  }
		  return function ConnectionScopedCompletionReceipt({ session }) {
		    const generation = (0, import_react11.useSyncExternalStore)(scope.generation.subscribe, scope.generation.getSnapshot, scope.generation.getSnapshot);
		    const store = scope.storeFor(generation);
		    if (!store || !session?.sessionId?.startsWith("kbn-t_")) return null;
		    return /* @__PURE__ */ (0, import_jsx_runtime12.jsx)(AttachedReceipt, { session, store });
		  };
		}

		// client/slash-hints.ts
		var SWARM_SLASH_HINTS = [
		  { name: "plan:", command: "swarm-plan", description: "\u8702\u7FA4\u9700\u6C42\u89C4\u5212\uFF1A\u53EA\u6F84\u6E05\u4E0D\u6539\u4EE3\u7801\uFF08\u7B49\u4EF7 /plan:\uFF09", hint: "<\u9700\u6C42\u63CF\u8FF0>" },
		  { name: "openspec:", command: "swarm-openspec", description: "\u786E\u8BA4\u6E05\u5355\u5E76\u521B\u5EFA\u4EA4\u4ED8\u94FE\uFF08\u7B49\u4EF7 /openspec:\uFF09", hint: "[\u6E05\u5355 ref]" },
		  { name: "learning", command: "swarm-learning", description: "\u4ECE\u4EA4\u4ED8\u94FE\u84B8\u998F\u7ECF\u9A8C\uFF08\u7B49\u4EF7 /learning\uFF09", hint: "[chainId]" },
		  { name: "sms", command: "swarm-sms", description: "\u6295\u9012\u94FE\u62A5\u544A\u5230\u4F01\u5FAE\uFF08\u7B49\u4EF7 /sms\uFF09", hint: "[chainId|blocked] [-s]" }
		];
		function swarmSlashCandidates(query, position) {
		  if (position !== "leading") return [];
		  const needle = query.trim().toLowerCase();
		  return SWARM_SLASH_HINTS.filter((row) => !needle || row.name.toLowerCase().startsWith(needle)).map((row) => ({ name: row.name, description: row.description, hint: row.hint }));
		}
		function hintForToken(token) {
		  const name2 = token.replace(/^\//, "");
		  return SWARM_SLASH_HINTS.find((row) => row.name === name2 || row.name.replace(/:$/, "") === name2 || row.command === name2);
		}
		function buildClaim(hint, session, ctx) {
		  return {
		    token: `/${hint.name} `,
		    hint: hint.hint,
		    submit: async (args) => {
		      const live = (() => {
		        try {
		          return ctx.sessions?.binding?.(session.sessionId)?.session;
		        } catch {
		          return void 0;
		        }
		      })();
		      if (!live || typeof live.command !== "function") {
		        return { kind: "error", text: `\u5F53\u524D\u4F1A\u8BDD\u5C1A\u4E0D\u53EF\u63D0\u4EA4 /${hint.command}\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002` };
		      }
		      const line = `/${hint.command}${args.trim() ? " " + args.trim() : ""}`;
		      const commandName = line.split(" ")[0];
		      try {
		        const result = await live.command(line);
		        if (result && result.ok === false) {
		          return { kind: "error", text: `${commandName} \u6267\u884C\u5931\u8D25\uFF1A${result.error?.code ?? "unknown"} ${result.error?.message ?? ""}`.trim() };
		        }
		        if (result?.value && result.value.matched === false) {
		          return { kind: "error", text: `\u5BBF\u4E3B\u672A\u63D0\u4F9B ${commandName} \u6307\u4EE4\uFF0C\u8BF7\u786E\u8BA4 dsh-swarm \u5DF2\u52A0\u8F7D\u3002` };
		        }
		        return { kind: "success" };
		      } catch (error) {
		        return { kind: "error", text: `${commandName} \u6267\u884C\u5931\u8D25\uFF1A${String(error instanceof Error ? error.message : error)}` };
		      }
		    }
		  };
		}
		function registerSwarmSlashHints(ctx) {
		  const triggers = (() => {
		    try {
		      return ctx.get?.("inputTriggers");
		    } catch {
		      return void 0;
		    }
		  })();
		  if (!triggers || typeof triggers.registerSource !== "function") return () => {
		  };
		  const source = {
		    trigger: "/",
		    name: "swarm-prefix",
		    order: -1,
		    async candidates(_session, req) {
		      return swarmSlashCandidates(req.query, req.position);
		    },
		    onPick(pick) {
		      const hint = hintForToken(pick.candidate.name);
		      return hint ? { claim: buildClaim(hint, pick.session, ctx) } : void 0;
		    },
		    matchSpace(session, token) {
		      const hint = hintForToken(token);
		      return hint ? { claim: buildClaim(hint, session, ctx) } : void 0;
		    },
		    async matchEnter(session, line) {
		      const token = line.trim().split(/\s/)[0] ?? "";
		      const hint = hintForToken(token);
		      return hint ? { claim: buildClaim(hint, session, ctx) } : void 0;
		    }
		  };
		  try {
		    const dispose = triggers.registerSource(source);
		    return typeof dispose === "function" ? dispose : () => {
		    };
		  } catch {
		    return () => {
		    };
		  }
		}

		// client/kanban.css
		var kanban_default = `/* T32\uFF1A\u5361\u7247/\u8FDE\u63A5\u7EBF\u7B49\u5C40\u90E8\u8FC7\u6E21\u4FDD\u6301 120-180ms\uFF1Bprefers-reduced-motion \u5168\u5C40\u5173\u95ED */
		.dsh-kb-tab {
		  /* DSH \u8BBE\u8BA1\u4EE4\u724C\uFF08\u6D45/\u6DF1\u8272\u968F body[data-ds-dark-theme] \u81EA\u52A8\u5207\u6362\uFF09\u2014\u2014\u7981\u6B62\u786C\u7F16\u7801\u989C\u8272 */
		  --dsh-kb-surface: var(--dsw-alias-bg-layer-1);
		  --dsh-kb-surface-elev: var(--dsw-alias-bg-layer-3);
		  --dsh-kb-text-primary: var(--dsw-alias-label-primary);
		  --dsh-kb-text-secondary: var(--dsw-alias-label-secondary);
		  --dsh-kb-text-tertiary: var(--dsw-alias-label-tertiary);
		  --dsh-kb-border: var(--dsh-kb-border);
		  --dsh-kb-hover: var(--dsw-alias-interactive-bg-hover);
		  --dsh-kb-mask: var(--dsw-alias-bg-mask-3);
		  --dsh-kb-input: var(--dsw-specific-input-major);
		  --dsh-kb-inline-code: var(--dsw-alias-markdown-inline-code);
		  /* \u5927\u5706\u89D2\u5951\u7EA6\uFF08\u5BF9\u9F50 DSH \u5361\u7247 16px\uFF09\uFF0C\u540E\u7EED UI \u4E00\u5F8B\u590D\u7528 */
		  --dsh-kb-radius-lg: 16px;
		  --dsh-kb-radius-md: 10px;
		  --dsh-kb-radius-sm: 8px;
		  /* \u72B6\u6001\u8272 \u2192 DSH \u8BED\u4E49\u4EE4\u724C */
		  --dsh-kb-complete: var(--dsw-alias-state-success-primary);
		  --dsh-kb-active: var(--dsw-alias-state-business-primary);
		  --dsh-kb-blocked: var(--dsw-alias-state-error-primary);
		  --dsh-kb-pending: currentColor;
		  /* \u89D2\u8272\u8272\uFF1ADSH \u6709\u7B49\u4EF7\u4EE4\u724C\u5219\u590D\u7528\uFF1Bp/pt/dt \u65E0 DSH \u7B49\u4EF7\u8272\uFF0C\u4FDD\u7559\u539F\u503C */
		  --dsh-kb-v: var(--dsw-alias-state-business-primary);
		  --dsh-kb-p: #a855f7;
		  --dsh-kb-w: var(--dsw-alias-state-success-primary);
		  --dsh-kb-d: var(--dsw-alias-state-warn-primary);
		  --dsh-kb-pt: #6366f1; /* \u8BA1\u5212\u8BC4\u5BA1\uFF1A\u975B/\u6D45\u84DD */
		  --dsh-kb-dt: #ec4899; /* \u5B9E\u73B0\u8BC4\u5BA1\uFF1A\u73AB\u7EA2 */
		  height: 100%;
		  width: 100%;
		  /* \u63A5\u5165\u5BBF\u4E3B\u4F1A\u8BDD\u6D41\u5BBD\u5EA6\u7CFB\u7EDF\uFF1A\u81EA\u9002\u5E94 clamp + \u62D6\u62FD\u504F\u597D\uFF08--dsh-chat-content-width \u7531
		     \u5BBF\u4E3B ConversationRoot \u5B9A\u4E49\uFF0C\u62D6\u62FD\u624B\u67C4\u5B98\u65B9\u5DF2\u5B9E\u73B0\uFF09\uFF1B780px \u4EC5\u4E3A\u53D8\u91CF\u7F3A\u5931\u65F6\u7684\u515C\u5E95 */
		  min-width: 0;
		  max-width: var(--dsh-chat-content-width, 780px);
		  margin-inline: auto;
		  display: flex;
		  flex-direction: column;
		  color: inherit;
		  background: var(--dsw-alias-bg-base);
		  pointer-events: auto;
		  font-size: 13px;
		  line-height: 1.45;
		  overflow: hidden;
		}

		.dsh-kb-banner {
		  flex: 0 0 auto;
		  padding: 6px 12px;
		  font-size: 12px;
		  border-bottom: 1px solid var(--dsh-kb-border);
		}
		.dsh-kb-banner--reconnecting,
		.dsh-kb-banner--loading {
		  color: var(--dsh-kb-active);
		}
		.dsh-kb-banner--error {
		  color: var(--dsh-kb-blocked);
		}

		.dsh-kb-tab-body {
		  flex: 1 1 auto;
		  min-height: 0;
		  overflow: auto;
		  padding: 8px;
		}

		.dsh-kb-loading {
		  flex: 1 1 auto;
		  display: flex;
		  align-items: center;
		  justify-content: center;
		  color: currentColor;
		  opacity: 0.7;
		}

		.dsh-kb-toolbar {
		  position: sticky;
		  top: 0;
		  z-index: 1;
		  padding-bottom: 8px;
		}
		.dsh-kb-toolbar input {
		  width: 100%;
		  box-sizing: border-box;
		  padding: 6px 10px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-md);
		  background: var(--dsh-kb-input);
		  color: var(--dsh-kb-text-primary);
		}

		.dsh-kb-rail {
		  display: flex;
		  flex-direction: column;
		}
		/* \u72B6\u6001\u7B5B\u9009 chip \u7EC4\uFF1A\u6267\u884C\u4E2D/\u963B\u585E/\u5931\u8D25/\u5DF2\u5B8C\u6210\uFF08\u591A\u9009\u5E76\u96C6\uFF1B\u7A7A=\u9ED8\u8BA4\u89C6\u56FE\uFF09 */
		.dsh-kb-filters {
		  display: flex;
		  flex-wrap: wrap;
		  gap: 6px;
		  padding: 0 0 8px;
		}
		.dsh-kb-filter {
		  display: inline-flex;
		  align-items: center;
		  padding: 2px 10px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: 999px;
		  background: transparent;
		  color: currentColor;
		  font: inherit;
		  cursor: pointer;
		  user-select: none;
		  transition: background-color 150ms ease, border-color 150ms ease, color 150ms ease;
		}
		.dsh-kb-filter:hover {
		  background: var(--dsh-kb-hover);
		}
		.dsh-kb-filter--active {
		  border-color: var(--dsh-kb-active);
		  color: var(--dsh-kb-active);
		  background: color-mix(in srgb, var(--dsh-kb-active) 10%, transparent);
		}

		.dsh-kb-chain {
		  margin-bottom: 10px;
		}
		.dsh-kb-chain__title {
		  display: flex;
		  align-items: center;
		  gap: 8px;
		  box-sizing: border-box;
		  width: 100%;
		  padding: 6px 8px;
		  border: 0;
		  border-radius: var(--dsh-kb-radius-sm);
		  background: transparent;
		  color: var(--dsh-kb-text-primary);
		  font: inherit;
		  text-align: left;
		  cursor: pointer;
		  transition: background-color 150ms ease;
		}
		.dsh-kb-chain__title:hover {
		  background: var(--dsh-kb-hover);
		}
		/* \u6BCF\u6761\u94FE\u8DEF\u524D\u7684\u6298\u53E0\u7BAD\u5934\uFF08\u4E0E DSH \u6298\u53E0\u4EA4\u4E92\u4E00\u81F4\uFF1A\u7EC6 chevron\uFF0C\u5C55\u5F00\u65F6\u65CB\u8F6C\uFF0C150ms \u8FC7\u6E21\uFF09 */
		.dsh-kb-chain__chevron {
		  flex: 0 0 auto;
		  width: 7px;
		  height: 7px;
		  border-top: 1.5px solid currentColor;
		  border-right: 1.5px solid currentColor;
		  transform: rotate(45deg);
		  opacity: 0.7;
		  transition: transform 150ms ease;
		}
		.dsh-kb-chain__title[aria-expanded='true'] .dsh-kb-chain__chevron {
		  transform: rotate(135deg);
		}
		.dsh-kb-chain__name {
		  flex: 1 1 auto;
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-chain__meta {
		  flex: 0 0 auto;
		  white-space: nowrap;
		  opacity: 0.7;
		}
		.dsh-kb-chain__status {
		  flex: 0 0 auto;
		  padding: 2px 6px;
		  border-radius: 999px;
		  background: rgba(230, 176, 71, 0.14);
		  color: var(--dsh-kb-warning, #a87512);
		  font-size: 11px;
		  white-space: nowrap;
		}
		/* \u5DF2\u5B8C\u6210\u94FE\u7684\u6536\u5C3E\u72B6\u6001\uFF1A\u6210\u529F\u8272\uFF0C\u907F\u514D"\u770B\u8D77\u6765\u8FD8\u5728\u7B49"\u3002 */
		.dsh-kb-chain__status--done {
		  background: color-mix(in srgb, var(--dsh-kb-complete) 14%, transparent);
		  color: var(--dsh-kb-complete);
		}
		/* \u6536\u5C3E\u8BF4\u660E\u7559\u75D5\uFF1A\u73B0\u573A\u4FDD\u7559\u3001\u5BA1\u8BA1\u590D\u6838\u95ED\u73AF\u7B49\u975E\u963B\u585E\u4E8B\u5B9E\uFF08\u4E0D\u5360\u7528\u544A\u8B66\u4F4D\uFF09\u3002 */
		.dsh-kb-chain__note {
		  padding: 4px 8px;
		  margin: 2px 0 6px;
		  border-left: 3px solid var(--dsh-kb-border);
		  color: var(--dsh-kb-text-secondary);
		  font-size: 12px;
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-chain__warning {
		  padding: 4px 8px;
		  margin: 2px 0 6px;
		  border-left: 3px solid var(--dsh-kb-blocked);
		  color: var(--dsh-kb-blocked);
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		/* D23\uFF1A\u94FE\u5B8C\u6210\u9A8C\u6536\u6838\u5BF9\u8B66\u544A\u884C\uFF08completed \u94FE\u672A\u786E\u8BA4\u524D\u963B\u585E\u6700\u7EC8\u6C47\u62A5\uFF09 */
		.dsh-kb-chain__audit {
		  display: flex;
		  align-items: center;
		  gap: 8px;
		  white-space: normal;
		}
		.dsh-kb-chain__audit span {
		  flex: 1 1 auto;
		  overflow: hidden;
		}
		.dsh-kb-audit-confirm {
		  flex: 0 0 auto;
		  border: 1px solid var(--dsh-kb-blocked);
		  border-radius: var(--dsh-kb-radius-sm);
		  background: transparent;
		  color: var(--dsh-kb-blocked);
		  padding: 2px 10px;
		  cursor: pointer;
		  font: inherit;
		  transition: background-color 150ms ease, color 150ms ease;
		}
		.dsh-kb-audit-confirm:hover {
		  background: var(--dsh-kb-blocked);
		  color: #fff;
		}

		/* Task 8A\uFF1A\u94FE\u7EA7\u4EBA\u5DE5\u9A8C\u6536\u9762\u677F\uFF08DT \u4E4B\u540E\u3001W3 \u4E4B\u524D\uFF09\u3002 */
		.dsh-kb-acceptance {
		  display: flex;
		  flex-direction: column;
		  gap: 8px;
		  margin: 8px 0 4px;
		  padding: 10px 12px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-sm);
		}
		.dsh-kb-acceptance-head {
		  display: flex;
		  align-items: baseline;
		  gap: 8px;
		}
		.dsh-kb-acceptance-meta {
		  color: var(--dsh-kb-text-tertiary);
		  font-size: 12px;
		}
		.dsh-kb-acceptance-scenarios {
		  list-style: none;
		  margin: 0;
		  padding: 0;
		  display: flex;
		  flex-direction: column;
		  gap: 4px;
		}
		.dsh-kb-acceptance-scenario {
		  display: flex;
		  align-items: center;
		  gap: 8px;
		  flex-wrap: wrap;
		}
		.dsh-kb-acceptance-ref {
		  font-family: var(--dsh-kb-inline-code);
		  font-size: 12px;
		}
		.dsh-kb-acceptance-expected {
		  flex: 1 1 240px;
		}
		.dsh-kb-acceptance-operation {
		  color: var(--dsh-kb-text-tertiary);
		  font-size: 12px;
		}
		.dsh-kb-acceptance-status {
		  border-radius: 999px;
		  padding: 1px 8px;
		  font-size: 12px;
		  border: 1px solid var(--dsh-kb-border);
		}
		.dsh-kb-acceptance-status-passed {
		  border-color: var(--dsh-kb-complete);
		  color: var(--dsh-kb-complete);
		}
		.dsh-kb-acceptance-status-failed {
		  border-color: var(--dsh-kb-blocked);
		  color: var(--dsh-kb-blocked);
		}
		.dsh-kb-acceptance-required {
		  font-size: 12px;
		  color: var(--dsh-kb-text-tertiary);
		}
		.dsh-kb-acceptance-batches-label {
		  font-size: 12px;
		  color: var(--dsh-kb-text-tertiary);
		}
		.dsh-kb-acceptance-batches ul {
		  margin: 4px 0 0;
		  padding-left: 16px;
		}
		.dsh-kb-acceptance-actions {
		  display: flex;
		  flex-wrap: wrap;
		  align-items: flex-end;
		  gap: 8px;
		}
		.dsh-kb-acceptance-field {
		  display: flex;
		  flex-direction: column;
		  gap: 2px;
		  font-size: 12px;
		}
		.dsh-kb-acceptance-actions button {
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-sm);
		  background: transparent;
		  color: inherit;
		  padding: 4px 10px;
		  cursor: pointer;
		  font: inherit;
		}
		.dsh-kb-acceptance-actions button:disabled {
		  opacity: 0.55;
		  cursor: not-allowed;
		}
		.dsh-kb-acceptance-error {
		  color: var(--dsh-kb-blocked);
		  margin: 0;
		}
		.dsh-kb-acceptance-ok {
		  color: var(--dsh-kb-complete);
		  margin: 0;
		}
		.dsh-kb-acceptance-accepted {
		  margin: 0;
		  color: var(--dsh-kb-complete);
		}

		.dsh-kb-nodes {
		  list-style: none;
		  margin: 0;
		  padding: 0 0 0 12px;
		  display: flex;
		  flex-direction: column;
		  gap: 0;
		}
		.dsh-kb-node {
		  position: relative;
		  padding-left: 12px;
		}
		.dsh-kb-node::before {
		  content: '';
		  position: absolute;
		  left: 0;
		  top: 0;
		  bottom: 0;
		  width: 2px;
		  background: var(--dsh-kb-pending);
		  transition: background-color 150ms ease;
		}
		.dsh-kb-node--complete::before { background: var(--dsh-kb-complete); }
		.dsh-kb-node--active::before { background: var(--dsh-kb-active); }
		.dsh-kb-node--pending::before {
		  background: repeating-linear-gradient(to bottom, currentColor 0 3px, transparent 3px 6px);
		}
		.dsh-kb-node--blocked::before {
		  background: repeating-linear-gradient(to bottom, var(--dsh-kb-blocked) 0 4px, transparent 4px 8px);
		}

		.dsh-kb-task {
		  display: grid;
		  grid-template-columns: 22px minmax(0, 1fr) auto;
		  grid-template-rows: auto auto;
		  gap: 2px 8px;
		  width: 100%;
		  box-sizing: border-box;
		  padding: 6px 8px;
		  margin: 4px 0;
		  border: 1px solid transparent;
		  border-radius: var(--dsh-kb-radius-lg);
		  background: transparent;
		  color: var(--dsh-kb-text-primary);
		  font: inherit;
		  text-align: left;
		  cursor: pointer;
		  transition: border-color 150ms ease, background-color 150ms ease, opacity 150ms ease;
		}
		.dsh-kb-task:hover {
		  background: var(--dsh-kb-hover);
		}
		.dsh-kb-task[data-selected],
		.dsh-kb-task--active {
		  border-color: var(--dsh-kb-active);
		}
		/* T32\uFF1A\u5B8C\u6210\u4EFB\u52A1\u4FDD\u7559\u5728\u8F68\u9053\u4F46\u89C6\u89C9\u964D\u6743\uFF1B\u72B6\u6001\u8272\u4E0D\u53D8\u3001\u4E0D\u6574\u5361\u67D3\u8272 */
		.dsh-kb-task--complete {
		  opacity: 0.72;
		}
		.dsh-kb-task__title {
		  grid-column: 2;
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-task__status {
		  grid-column: 3;
		  color: currentColor;
		  opacity: 0.75;
		}
		.dsh-kb-task__meta {
		  grid-column: 2 / 4;
		  opacity: 0.6;
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-task__warn {
		  grid-column: 2 / 4;
		  display: inline-flex;
		  align-items: center;
		  gap: 4px;
		  color: var(--dsh-kb-blocked);
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-task__warn svg {
		  flex: 0 0 auto;
		}
		.dsh-kb-task__warn span {
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-task__blockinfo,
		.dsh-kb-task__contract {
		  grid-column: 2 / 4;
		  display: flex;
		  flex-wrap: wrap;
		  gap: 2px 10px;
		  color: var(--dsh-kb-text-secondary);
		  font-size: 11px;
		  line-height: 1.35;
		}
		.dsh-kb-task--complete .dsh-kb-task__status { color: var(--dsh-kb-complete); }
		.dsh-kb-task--blocked .dsh-kb-task__status { color: var(--dsh-kb-blocked); }
		/* D17\uFF1A\u9009\u4E2D\u4EFB\u52A1\u6240\u5728\u94FE\u8DEF\u7684\u4E0A\u6E38/\u5F53\u524D/\u4E0B\u6E38\u8DEF\u5F84\u5361\u9AD8\u4EAE\uFF1B\u4E0D\u6539\u53D8\u8FDE\u63A5\u7EBF\u8BED\u4E49\uFF0C\u9009\u4E2D\u5361\u4FDD\u6301\u5F3A\u8FB9\u6846 */
		.dsh-kb-task--related:not(.dsh-kb-task--active) {
		  border-color: color-mix(in srgb, var(--dsh-kb-active) 35%, transparent);
		  background: color-mix(in srgb, var(--dsh-kb-active) 6%, transparent);
		}

		.dsh-kb-empty {
		  padding: 24px 12px;
		  text-align: center;
		  color: var(--dsh-kb-text-secondary);
		  border: 1px dashed var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-lg);
		}

		.dsh-kb-profile {
		  grid-row: 1 / 3;
		  align-self: start;
		  width: 20px;
		  height: 20px;
		  border-radius: var(--dsh-kb-radius-sm);
		  display: inline-flex;
		  align-items: center;
		  justify-content: center;
		  font-size: 11px;
		  font-weight: 700;
		  color: #fff;
		}
		.dsh-kb-profile--v { background: var(--dsh-kb-v); }
		.dsh-kb-profile--p { background: var(--dsh-kb-p); }
		.dsh-kb-profile--w { background: var(--dsh-kb-w); }
		.dsh-kb-profile--d { background: var(--dsh-kb-d); }
		.dsh-kb-profile--pt { background: var(--dsh-kb-pt); }
		.dsh-kb-profile--dt { background: var(--dsh-kb-dt); }

		/* T27\uFF1A\u4EFB\u52A1\u5361\u5F39\u7A97\uFF08\u539F\u4F4D\u8BE6\u60C5\uFF09\u2014\u2014DSH \u9762\u677F\u98CE\u683C\uFF1A\u5927\u5706\u89D2 + \u62AC\u5347\u8868\u9762 + \u6D45/\u6DF1\u8272\u4EE4\u724C */
		.dsh-kb-detail {
		  display: flex;
		  flex-direction: column;
		  min-height: calc(100% - 16px);
		  margin: 8px;
		  padding: 12px 16px;
		  box-sizing: border-box;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-lg);
		  background: var(--dsh-kb-surface);
		  color: var(--dsh-kb-text-primary);
		  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.08);
		}
		.dsh-kb-detail__header {
		  display: flex;
		  align-items: center;
		  gap: 8px;
		  padding-bottom: 8px;
		  border-bottom: 1px solid var(--dsh-kb-border);
		}
		.dsh-kb-detail__header > button:not(.dsh-kb-unread) {
		  flex: 0 0 auto;
		  width: 28px;
		  height: 28px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-md);
		  background: transparent;
		  color: var(--dsh-kb-text-primary);
		  cursor: pointer;
		  font: inherit;
		  line-height: 1;
		  transition: background-color 150ms ease;
		}
		.dsh-kb-detail__header > button:not(.dsh-kb-unread):hover {
		  background: var(--dsh-kb-hover);
		}
		.dsh-kb-detail__identity {
		  flex: 1 1 auto;
		  min-width: 0;
		}
		.dsh-kb-detail__identity strong,
		.dsh-kb-detail__identity span {
		  display: block;
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-detail__actions {
		  display: flex;
		  gap: 4px;
		  flex: 0 0 auto;
		}
		.dsh-kb-detail__actions button {
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-md);
		  background: transparent;
		  color: var(--dsh-kb-text-primary);
		  padding: 4px 10px;
		  cursor: pointer;
		  font: inherit;
		  white-space: nowrap; /* 2026-09-15\uFF1A\u6A2A\u5411\u7A7A\u95F4\u4E0D\u8DB3\u65F6\u6309\u94AE\u6587\u5B57\u66FE\u88AB\u9010\u5B57\u7AD6\u6392 */
		  transition: border-color 150ms ease, color 150ms ease, background-color 150ms ease;
		}
		.dsh-kb-detail__actions button:hover {
		  background: var(--dsh-kb-hover);
		}
		.dsh-kb-detail__actions button[data-confirming='true'] {
		  border-color: var(--dsh-kb-blocked);
		  color: var(--dsh-kb-blocked);
		}
		.dsh-kb-detail__actions button:disabled {
		  opacity: 0.5;
		  cursor: default;
		}
		.dsh-kb-action-form {
		  display: inline-flex;
		  align-items: center;
		  gap: 4px;
		}
		.dsh-kb-action-form input {
		  width: 140px;
		  padding: 3px 8px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-sm);
		  background: var(--dsh-kb-input);
		  color: var(--dsh-kb-text-primary);
		  font: inherit;
		  font-size: 12px;
		}
		/* \u8BC4\u8BBA\u8F93\u5165\uFF1A\u6309 DSH \u53D1\u9001\u6D88\u606F\u6846\u98CE\u683C\u7EDF\u4E00\uFF08\u5927\u5706\u89D2\u590D\u7528 16px \u5951\u7EA6\u4EE4\u724C\uFF09 */
		.dsh-kb-comment-input {
		  display: block;
		  width: 100%;
		  box-sizing: border-box;
		  margin-top: 8px;
		  padding: 10px 14px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-lg); /* \u5927\u5706\u89D2\u53D1\u9001\u6846\uFF1A\u590D\u7528 16px \u5951\u7EA6 */
		  background: var(--dsh-kb-input);
		  color: var(--dsh-kb-text-primary);
		  font: inherit;
		}
		.dsh-kb-comment-input:focus {
		  outline: none;
		  border-color: var(--dsh-kb-active);
		}
		.dsh-kb-comment-input::placeholder {
		  color: var(--dsh-kb-text-tertiary);
		}
		.dsh-kb-unread {
		  flex: 0 0 auto;
		  border: 1px solid var(--dsh-kb-active);
		  border-radius: 999px;
		  background: color-mix(in srgb, var(--dsh-kb-active) 12%, transparent);
		  color: var(--dsh-kb-active);
		  padding: 2px 8px;
		  font: inherit;
		  font-size: 12px;
		  white-space: nowrap;
		  cursor: pointer;
		}
		.dsh-kb-action-error {
		  display: flex;
		  align-items: center;
		  gap: 8px;
		  padding: 6px 8px;
		  margin: 4px 0;
		  border-left: 3px solid var(--dsh-kb-blocked);
		  color: var(--dsh-kb-blocked);
		  font-size: 12px;
		}
		.dsh-kb-action-error span {
		  flex: 1 1 auto;
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-action-error button {
		  flex: 0 0 auto;
		  border: 1px solid currentColor;
		  border-radius: var(--dsh-kb-radius-sm);
		  background: transparent;
		  color: inherit;
		  padding: 1px 6px;
		  cursor: pointer;
		  font: inherit;
		}
		.dsh-kb-detail [role='tablist'] {
		  display: flex;
		  gap: 4px;
		  padding: 8px 0;
		  border-bottom: 1px solid var(--dsh-kb-border);
		}
		.dsh-kb-detail [role='tab'] {
		  border: 0;
		  border-radius: var(--dsh-kb-radius-sm);
		  background: transparent;
		  color: var(--dsh-kb-text-secondary);
		  padding: 4px 10px;
		  cursor: pointer;
		  transition: background-color 150ms ease, color 150ms ease;
		}
		.dsh-kb-detail [role='tab']:hover {
		  color: var(--dsh-kb-text-primary);
		  background: var(--dsh-kb-hover);
		}
		.dsh-kb-detail [role='tab'][aria-selected='true'] {
		  background: var(--dsh-kb-hover);
		  color: var(--dsh-kb-text-primary);
		}
		.dsh-kb-detail [role='tabpanel'] {
		  padding: 8px 0;
		  overflow: auto;
		}
		.dsh-kb-detail h4 {
		  margin: 8px 0 4px;
		  font-size: 12px;
		  text-transform: none;
		  color: var(--dsh-kb-text-secondary);
		}
		.dsh-kb-detail code {
		  background: var(--dsh-kb-inline-code);
		  border-radius: var(--dsh-kb-radius-sm);
		  padding: 1px 4px;
		}
		.dsh-kb-detail dl {
		  display: grid;
		  grid-template-columns: auto 1fr;
		  gap: 4px 8px;
		  margin: 8px 0;
		}
		.dsh-kb-detail dt { opacity: 0.7; color: var(--dsh-kb-text-tertiary); }
		.dsh-kb-detail dd { margin: 0; }
		.dsh-kb-detail time { opacity: 0.6; font-size: 12px; margin-inline-end: 4px; }

		/* \u8F68\u8FF9 tab \u53EF\u8BFB\u5316\uFF1A\u7269\u6D41\u5F0F\u7EB5\u5411\u65F6\u95F4\u8F74\uFF08\u56DB\u6001\u914D\u8272 + \u6700\u65B0\u8282\u70B9\u9AD8\u4EAE\uFF1B\u5F02\u5E38\u6574\u884C\u6807\u7EA2\uFF09 */
		.dsh-kb-timeline {
		  list-style: none;
		  margin: 0;
		  padding: 0;
		  display: flex;
		  flex-direction: column;
		}
		.dsh-kb-timeline__item {
		  position: relative;
		  display: grid;
		  grid-template-columns: 16px 1fr;
		  gap: 8px;
		  padding: 0 0 14px;
		}
		.dsh-kb-timeline__item:last-child {
		  padding-bottom: 0;
		}
		/* \u7EB5\u5411\u65F6\u95F4\u7EBF\uFF1A\u8D2F\u7A7F\u8282\u70B9\uFF08\u6700\u65B0\u8282\u70B9\u4E0A\u65B9\u7EBF\u4E0D\u5EF6\u4F38\uFF0C\u6A21\u62DF\u7269\u6D41\u5934\u8282\u70B9\uFF09 */
		.dsh-kb-timeline__axis {
		  position: relative;
		}
		.dsh-kb-timeline__item:not(:last-child) .dsh-kb-timeline__axis::after {
		  content: '';
		  position: absolute;
		  left: 50%;
		  top: 14px;
		  bottom: -4px;
		  width: 2px;
		  transform: translateX(-50%);
		  background: var(--dsh-kb-border);
		}
		.dsh-kb-timeline__dot {
		  position: relative;
		  z-index: 1;
		  display: block;
		  width: 10px;
		  height: 10px;
		  /* \u6C34\u5E73\u5C45\u4E2D\u4E8E 16px \u8F74\u5217\uFF08\u4E2D\u5FC3=8px\uFF09\uFF0C\u4E0E left:50% \u8FDE\u63A5\u7EBF\u5BF9\u9F50 */
		  margin: 2px auto 0;
		  border-radius: 50%;
		  border: 2px solid var(--dsh-kb-surface);
		  box-sizing: border-box;
		  background: var(--dsh-kb-text-tertiary);
		}
		/* \u56DB\u6001\u914D\u8272\uFF1Aneutral \u7070 / running \u84DD / success \u7EFF / exception \u7EA2 */
		.dsh-kb-timeline__item--running .dsh-kb-timeline__dot {
		  background: var(--dsh-kb-active);
		}
		.dsh-kb-timeline__item--success .dsh-kb-timeline__dot {
		  background: var(--dsh-kb-complete);
		}
		.dsh-kb-timeline__item--exception .dsh-kb-timeline__dot {
		  background: var(--dsh-kb-blocked);
		}
		/* \u6700\u65B0\u8282\u70B9\u9AD8\u4EAE\uFF1A\u4E3B\u8272\u5706\u70B9\u653E\u5927 + \u67D4\u548C\u8F89\u5149 */
		.dsh-kb-timeline__item--latest .dsh-kb-timeline__dot {
		  width: 12px;
		  height: 12px;
		  margin-top: 0;
		  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsh-kb-active) 22%, transparent);
		}
		.dsh-kb-timeline__item--latest.dsh-kb-timeline__item--success .dsh-kb-timeline__dot {
		  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsh-kb-complete) 22%, transparent);
		}
		.dsh-kb-timeline__item--latest.dsh-kb-timeline__item--exception .dsh-kb-timeline__dot {
		  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsh-kb-blocked) 22%, transparent);
		}
		/* \u5F02\u5E38\u884C\uFF1A\u6D45\u7EA2\u5E95 + \u5DE6\u4FA7\u7EA2\u6761\uFF0C\u6458\u8981\u7EA2\u52A0\u7C97 */
		.dsh-kb-timeline__item--exception .dsh-kb-timeline__body {
		  background: color-mix(in srgb, var(--dsh-kb-blocked) 8%, transparent);
		  border-left: 3px solid var(--dsh-kb-blocked);
		  border-radius: var(--dsh-kb-radius-sm);
		  padding: 6px 8px;
		}
		.dsh-kb-timeline__body {
		  min-width: 0;
		}
		.dsh-kb-timeline__row {
		  display: flex;
		  align-items: baseline;
		  gap: 8px;
		  flex-wrap: wrap;
		}
		.dsh-kb-timeline__label {
		  font-size: 13px;
		  font-weight: 600;
		  color: var(--dsh-kb-text-primary);
		}
		.dsh-kb-timeline__item--success .dsh-kb-timeline__label {
		  color: var(--dsh-kb-complete);
		}
		.dsh-kb-timeline__item--exception .dsh-kb-timeline__label {
		  color: var(--dsh-kb-blocked);
		}
		.dsh-kb-timeline__summary {
		  margin: 2px 0 0;
		  font-size: 12px;
		  color: var(--dsh-kb-text-secondary);
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-timeline__item--exception .dsh-kb-timeline__summary {
		  color: var(--dsh-kb-blocked);
		  font-weight: 600;
		}
		.dsh-kb-timeline__author {
		  display: block;
		  margin-top: 2px;
		  font-size: 11px;
		  opacity: 0.7;
		  color: var(--dsh-kb-text-tertiary);
		}

		.dsh-kb-spec-attachments {
		  list-style: none;
		  margin: 4px 0;
		  padding: 0;
		  display: flex;
		  flex-direction: column;
		  gap: 4px;
		}
		.dsh-kb-spec-attachments li {
		  display: flex;
		  align-items: baseline;
		  gap: 6px;
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-spec-attachment__kind {
		  font-size: 11px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-sm);
		  padding: 0 4px;
		  opacity: 0.8;
		}

		@media (prefers-reduced-motion: reduce) {
		  .dsh-kb-tab * {
		    transition-duration: 0ms !important;
		  }
		}

		/* \u6574\u94FE\u5220\u9664\u6309\u94AE\uFF1A\u9ED8\u8BA4\u9690\u85CF\uFF0Chover \u9700\u6C42\u6807\u9898\u884C\u65F6\u51FA\u73B0\uFF08GUI \u4EC5 human\uFF0C\u4E8C\u6B21\u786E\u8BA4\uFF09 */
		.dsh-kb-chain__delete {
		  flex: 0 0 auto;
		  border: 0;
		  background: transparent;
		  color: currentColor;
		  opacity: 0;
		  font: inherit;
		  line-height: 1;
		  padding: 2px 4px;
		  cursor: pointer;
		  transition: opacity 150ms ease, color 150ms ease;
		}
		.dsh-kb-chain__title:hover .dsh-kb-chain__delete,
		.dsh-kb-chain__delete:focus-visible { opacity: 0.7; }
		.dsh-kb-chain__delete:hover { opacity: 1; color: var(--dsh-kb-blocked); }
		/* \u5220\u9664\u4E8C\u6B21\u786E\u8BA4\u5F39\u7A97\uFF08\u590D\u7528 rename \u5F39\u7A97\u5916\u58F3/\u5706\u89D2\u5951\u7EA6\uFF09 */
		.dsh-kb-delete-modal__text {
		  color: var(--dsh-kb-text-secondary);
		  font-size: 13px;
		  line-height: 1.5;
		}
		.dsh-kb-delete-modal__error {
		  color: var(--dsh-kb-blocked);
		  font-size: 12px;
		}
		.dsh-kb-rename-modal__actions .dsh-kb-delete-confirm {
		  border-color: transparent;
		  background: var(--dsw-alias-state-error-primary);
		  color: #fff;
		}
		/* T7\uFF1A\u94FE\u6807\u9898\u6539\u540D\u94C5\u7B14\u6309\u94AE + \u8F7B\u91CF\u5F39\u7A97\uFF08GUI \u4EC5 human\uFF1B\u89D2\u8272\u5361\u4E0D\u53EF\u6539\u540D\uFF09 */
		.dsh-kb-chain__rename {
		  flex: 0 0 auto;
		  border: 0;
		  background: transparent;
		  color: currentColor;
		  opacity: 0.55;
		  font: inherit;
		  line-height: 1;
		  padding: 2px 4px;
		  cursor: pointer;
		}
		.dsh-kb-chain__rename:hover { opacity: 1; }
		/* \u9700\u6C42\u94FE\u4E3B Agent \u4F1A\u8BDD\u5165\u53E3\uFF1B\u4EC5\u5728\u5BBF\u4E3B\u4F1A\u8BDD\u5217\u8868\u4E2D\u5B58\u5728\u5BF9\u5E94 ID \u65F6\u76F4\u63A5\u8DF3\u8F6C\u3002 */
		.dsh-kb-chain__session {
		  flex: 0 0 auto;
		  border: 0;
		  background: transparent;
		  color: currentColor;
		  font: inherit;
		  font-size: 12px;
		  line-height: 1;
		  padding: 2px 6px;
		  border-radius: 4px;
		  cursor: pointer;
		  transition: background 150ms ease;
		}
		.dsh-kb-chain__session:hover:not(:disabled) { background: rgba(255, 255, 255, 0.12); }
		/* \u4EBA\u5DE5\u6062\u590D\u6309\u94AE\uFF082026-09-15\uFF09\uFF1A\u4EC5 blocked \u94FE\u663E\u793A\uFF0C\u5E38\u663E\uFF08\u4F4E\u9891\u9AD8\u4EF7\u503C\u573A\u666F\uFF0C\u660E\u786E\u6027\u4F18\u5148\u4E8E\u7D27\u51D1\u6027\uFF09 */
		.dsh-kb-chain__reopen {
		  flex: 0 0 auto;
		  border: 0;
		  background: transparent;
		  color: currentColor;
		  font: inherit;
		  font-size: 12px;
		  line-height: 1;
		  padding: 2px 6px;
		  border-radius: 4px;
		  cursor: pointer;
		  transition: background 150ms ease;
		}
		.dsh-kb-chain__reopen:hover { background: rgba(255, 255, 255, 0.12); }
		.dsh-kb-task__status-row {
		  display: flex;
		  align-items: center;
		  gap: 4px;
		}
		.dsh-kb-task__session {
		  flex: none;
		  padding: 0 6px;
		  font-size: 11px;
		  line-height: 18px;
		  border: 1px solid color-mix(in srgb, currentColor 40%, transparent);
		  border-radius: 4px;
		  background: transparent;
		  color: inherit;
		  cursor: pointer;
		  opacity: 0.85;
		}
		.dsh-kb-task__session:hover {
		  opacity: 1;
		}
		.dsh-kb-rename-overlay {
		  position: fixed;
		  inset: 0;
		  z-index: 1000;
		  background: var(--dsh-kb-mask);
		  display: flex;
		  align-items: center;
		  justify-content: center;
		}
		.dsh-kb-rename-modal {
		  display: flex;
		  flex-direction: column;
		  gap: 8px;
		  min-width: 280px;
		  padding: 16px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-lg);
		  background: var(--dsh-kb-surface-elev);
		  color: var(--dsh-kb-text-primary);
		  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
		}
		.dsh-kb-rename-modal__label {
		  color: var(--dsh-kb-text-primary);
		  font-size: 13px;
		  font-weight: 600;
		}
		.dsh-kb-unblock-diagnosis {
		  display: grid;
		  gap: 4px;
		  padding: 8px 10px;
		  border-radius: var(--dsh-kb-radius-md);
		  background: var(--dsh-kb-hover);
		  color: var(--dsh-kb-text-secondary);
		  font-size: 12px;
		  line-height: 1.45;
		}
		.dsh-kb-unblock-diagnosis ul {
		  margin: 4px 0 0;
		  padding-left: 18px;
		}
		.dsh-kb-unblock-choice {
		  display: grid;
		  gap: 6px;
		  margin: 0;
		  padding: 0;
		  border: 0;
		}
		.dsh-kb-unblock-choice legend {
		  margin-bottom: 2px;
		  color: var(--dsh-kb-text-primary);
		  font-size: 12px;
		  font-weight: 600;
		}
		.dsh-kb-unblock-choice label {
		  display: flex;
		  align-items: flex-start;
		  gap: 8px;
		  padding: 6px 8px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-md);
		  cursor: pointer;
		}
		.dsh-kb-unblock-choice label:has(input:checked) {
		  border-color: var(--dsh-kb-active);
		  background: color-mix(in srgb, var(--dsh-kb-active) 7%, transparent);
		}
		.dsh-kb-unblock-choice small {
		  display: block;
		  margin-top: 1px;
		  color: var(--dsh-kb-text-secondary);
		  font-size: 11px;
		  line-height: 1.35;
		}
		.dsh-kb-rename-modal__input {
		  padding: 6px 10px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-md);
		  background: var(--dsh-kb-input);
		  color: var(--dsh-kb-text-primary);
		  font: inherit;
		}
		.dsh-kb-rename-modal__input:focus {
		  outline: none;
		  border-color: var(--dsh-kb-active);
		}
		.dsh-kb-rename-modal__actions {
		  display: flex;
		  justify-content: flex-end;
		  gap: 8px;
		}
		.dsh-kb-rename-modal__actions button {
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-md);
		  background: transparent;
		  color: var(--dsh-kb-text-primary);
		  font: inherit;
		  padding: 4px 14px;
		  cursor: pointer;
		  transition: background-color 150ms ease;
		}
		.dsh-kb-rename-modal__actions button:hover {
		  background: var(--dsh-kb-hover);
		}
		.dsh-kb-rename-modal__actions .dsh-kb-rename-save {
		  border-color: transparent;
		  background: var(--dsw-alias-button-primary-fill);
		  color: var(--dsw-alias-label-primary-foreground);
		}
		/* 2026-09-15\uFF1A\u5F39\u7A97\u64CD\u4F5C\u6309\u94AE\u7684\u7981\u7528/\u5728\u9014\u89C6\u89C9\uFF08\u6B64\u524D\u5B8C\u5168\u7F3A\u5931\u2014\u2014disabled \u65E0\u89C6\u89C9\u5DEE\u5F02\uFF0C\u70B9\u51FB\u50CF"\u6CA1\u53CD\u5E94"\uFF09 */
		.dsh-kb-rename-modal__actions button:disabled { opacity: 0.5; cursor: not-allowed; }
		.dsh-kb-rename-modal__hint {
		  color: var(--dsh-kb-text-secondary);
		  font-size: 12px;
		  line-height: 1.4;
		}
		.dsh-kb-rename-modal__success {
		  color: #2ea043;
		  font-size: 12px;
		  line-height: 1.4;
		}

		/* Swarm \u914D\u7F6E\u9762\u677F\u300C\u8BC4\u5BA1\u5F15\u64CE\uFF08ocr\uFF09\u300D\u5361\uFF1A\u5B89\u88C5\u4E2D spinner \u884C\u4E0E\u72B6\u6001\u884C\uFF08\u6210\u529F\u7EFF / \u8B66\u793A\u9EC4\uFF09 */
		.dsh-kb-config__installing {
		  display: flex;
		  align-items: center;
		  gap: 10px;
		  margin: 8px 0;
		}
		.dsh-kb-config__installing button {
		  margin-left: auto;
		  padding: 4px 12px;
		  border: 1px solid var(--dsh-kb-config-border, #333);
		  border-radius: 10px;
		  background: transparent;
		  color: inherit;
		  font: inherit;
		  cursor: pointer;
		}
		.dsh-kb-config__installing-spinner {
		  flex: 0 0 auto;
		  width: 14px;
		  height: 14px;
		  border: 2px solid var(--dsw-alias-border-l2, #666);
		  border-top-color: transparent;
		  border-radius: 50%;
		  animation: dsh-kb-ocr-spin 0.9s linear infinite;
		}
		@keyframes dsh-kb-ocr-spin {
		  to { transform: rotate(360deg); }
		}
		.dsh-kb-config__ocr-ok { color: var(--dsw-alias-state-success-primary, #2e9e5b); margin: 6px 0; }
		.dsh-kb-config__ocr-warn { color: var(--dsw-alias-state-warning-primary, #b8860b); margin: 6px 0; }
		.dsh-kb-config__installing button,
		.dsh-kb-config__card > button {
		  margin-top: 8px;
		}
		.dsh-kb-config__card > button {
		  padding: 6px 16px;
		  border: 1px solid var(--dsh-kb-config-border, #333);
		  border-radius: 10px;
		  background: transparent;
		  color: inherit;
		  font: inherit;
		  cursor: pointer;
		  transition: background-color 150ms ease;
		}
		.dsh-kb-config__card > button:hover:not([disabled]) { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12)); }
		.dsh-kb-config__card > button[disabled] { opacity: 0.5; cursor: not-allowed; }
		.dsh-kb-config__select-trigger:disabled { opacity: 0.5; cursor: not-allowed; }

		.dsh-kb-toast {
		  position: fixed;
		  z-index: 1101;
		  top: 72px;
		  left: 50%;
		  display: flex;
		  align-items: center;
		  gap: 12px;
		  max-width: min(520px, calc(100vw - 32px));
		  padding: 10px 14px;
		  transform: translateX(-50%);
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-md);
		  background: var(--dsh-kb-surface-elev);
		  color: var(--dsh-kb-text-primary);
		  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.2);
		  font-size: 13px;
		}
		.dsh-kb-toast span { flex: 1 1 auto; }
		.dsh-kb-toast button {
		  flex: 0 0 auto;
		  border: 0;
		  background: transparent;
		  color: inherit;
		  font: inherit;
		  font-size: 18px;
		  line-height: 1;
		  cursor: pointer;
		}
		.dsh-kb-completion-receipt {
		  box-sizing: border-box;
		  width: min(var(--dsh-chat-content-width, 780px), calc(100% - 32px));
		  max-width: var(--dsh-chat-content-width, 780px);
		  min-height: 48px;
		  padding: 8px 12px;
		  margin: 0 auto 8px;
		  display: flex;
		  align-items: center;
		  gap: 8px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: var(--dsh-kb-radius-lg);
		  background: var(--dsh-kb-surface-elev);
		  color: var(--dsh-kb-text-primary);
		  box-shadow: 0 6px 18px color-mix(in srgb, var(--dsw-alias-bg-base) 30%, transparent);
		  font-size: 13px;
		  line-height: 1.4;
		}
		.dsh-kb-completion-receipt--error {
		  border-color: var(--dsh-kb-blocked);
		  background: color-mix(in srgb, var(--dsh-kb-blocked) 8%, var(--dsh-kb-surface-elev));
		}
		.dsh-kb-completion-receipt--success {
		  border-color: var(--dsh-kb-complete);
		  background: color-mix(in srgb, var(--dsh-kb-complete) 8%, var(--dsh-kb-surface-elev));
		}
		.dsh-kb-completion-receipt--info {
		  border-color: var(--dsh-kb-active);
		  background: color-mix(in srgb, var(--dsh-kb-active) 8%, var(--dsh-kb-surface-elev));
		}
		.dsh-kb-completion-receipt__icon {
		  flex: 0 0 auto;
		  width: 24px;
		  height: 24px;
		  display: inline-flex;
		  align-items: center;
		  justify-content: center;
		  border: 1px solid currentColor;
		  border-radius: 50%;
		  font-weight: 700;
		}
		.dsh-kb-completion-receipt--error .dsh-kb-completion-receipt__icon { color: var(--dsh-kb-blocked); }
		.dsh-kb-completion-receipt--success .dsh-kb-completion-receipt__icon { color: var(--dsh-kb-complete); }
		.dsh-kb-completion-receipt--info .dsh-kb-completion-receipt__icon { color: var(--dsh-kb-active); }
		.dsh-kb-completion-receipt__text {
		  min-width: 0;
		  flex: 1 1 auto;
		  display: flex;
		  align-items: baseline;
		  gap: 6px;
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-completion-receipt__text strong {
		  flex: 0 0 auto;
		  font-weight: 600;
		}
		.dsh-kb-completion-receipt__text > span {
		  min-width: 0;
		  overflow: hidden;
		  color: var(--dsh-kb-text-secondary);
		  text-overflow: ellipsis;
		  white-space: nowrap;
		}
		.dsh-kb-completion-receipt__close {
		  flex: 0 0 auto;
		  width: 22px;
		  height: 22px;
		  padding: 0;
		  border: 0;
		  border-radius: 50%;
		  background: transparent;
		  color: var(--dsh-kb-text-tertiary);
		  font: inherit;
		  font-size: 16px;
		  line-height: 1;
		  cursor: pointer;
		}
		.dsh-kb-completion-receipt__close:hover {
		  background: var(--dsh-kb-hover);
		  color: var(--dsh-kb-text-primary);
		}

		.dsh-kb-completion-receipt--decision {
		  flex-direction: column;
		  align-items: stretch;
		  gap: 0;
		  padding: 0;
		  overflow: hidden;
		}
		.dsh-kb-completion-receipt__row {
		  display: flex;
		  align-items: center;
		  gap: 8px;
		  min-height: 46px;
		  padding: 8px 10px 8px 12px;
		  box-sizing: border-box;
		}
		.dsh-kb-completion-receipt__toggle {
		  flex: 1 1 auto;
		  min-width: 0;
		  display: flex;
		  align-items: center;
		  gap: 8px;
		  padding: 0;
		  border: 0;
		  background: transparent;
		  color: inherit;
		  font: inherit;
		  text-align: left;
		  cursor: pointer;
		}
		.dsh-kb-completion-receipt__toggle:hover .dsh-kb-completion-receipt__chevron {
		  color: var(--dsh-kb-text-primary);
		  border-color: var(--dsh-kb-text-tertiary);
		}
		.dsh-kb-completion-receipt__summary {
		  flex: 1 1 auto;
		  min-width: 0;
		  overflow: hidden;
		  text-overflow: ellipsis;
		  white-space: nowrap;
		  color: var(--dsh-kb-text-secondary);
		}
		.dsh-kb-completion-receipt__chevron {
		  flex: 0 0 auto;
		  padding: 1px 7px;
		  border: 1px solid var(--dsh-kb-border);
		  border-radius: 999px;
		  color: var(--dsh-kb-text-tertiary);
		  font-size: 11px;
		  line-height: 1.6;
		  white-space: nowrap;
		}
		.dsh-kb-completion-receipt__body {
		  display: flex;
		  flex-direction: column;
		  gap: 8px;
		  max-height: min(320px, 42vh);
		  padding: 10px 12px 12px;
		  overflow-y: auto;
		  overscroll-behavior: contain;
		  border-top: 1px solid color-mix(in srgb, var(--dsh-kb-border) 70%, transparent);
		  line-height: 1.6;
		}
		.dsh-kb-completion-receipt__body[hidden] {
		  display: none;
		}
		.dsh-kb-completion-receipt__reason {
		  margin: 0;
		  color: var(--dsh-kb-text-primary);
		  white-space: pre-wrap;
		  overflow-wrap: anywhere;
		}
		.dsh-kb-completion-receipt__meta {
		  display: flex;
		  flex-direction: column;
		  gap: 4px;
		  color: var(--dsh-kb-text-secondary);
		}
		.dsh-kb-completion-receipt__meta p {
		  margin: 0;
		  white-space: pre-wrap;
		  overflow-wrap: anywhere;
		}
		.dsh-kb-completion-receipt__body .dsh-kb-decision {
		  margin: 0;
		  padding: 10px 12px;
		  border-left: 3px solid var(--dsh-kb-blocked);
		  border-radius: var(--dsh-kb-radius-md);
		  background: color-mix(in srgb, var(--dsh-kb-blocked) 5%, transparent);
		}
		.dsh-kb-completion-receipt__body .dsh-kb-decision__title {
		  margin-bottom: 6px;
		  font-size: 13px;
		}
		.dsh-kb-completion-receipt__body .dsh-kb-decision p {
		  margin: 4px 0;
		  line-height: 1.55;
		}
		.dsh-kb-completion-receipt__body .dsh-kb-decision__options {
		  margin: 6px 0;
		}
		.dsh-kb-completion-receipt__body .dsh-kb-decision__options ul {
		  margin: 2px 0 0;
		  padding-left: 18px;
		  display: flex;
		  flex-direction: column;
		  gap: 2px;
		}

		.dsh-kb-system-note {
		  padding: 6px 10px;
		  margin: 6px 0;
		  border-left: 3px solid var(--dsh-kb-active);
		  color: var(--dsh-kb-text-secondary);
		  font-size: 12px;
		}

		.dsh-kb-decision {
		  padding: 8px 10px;
		  margin: 6px 0;
		  border-left: 3px solid var(--dsh-kb-blocked);
		  color: var(--dsh-kb-text-secondary);
		  font-size: 12px;
		}
		.dsh-kb-decision__title {
		  display: block;
		  color: var(--dsh-kb-blocked);
		  margin-bottom: 4px;
		}
		.dsh-kb-decision p {
		  margin: 3px 0;
		  white-space: pre-wrap;
		  overflow-wrap: anywhere;
		}
		.dsh-kb-decision__options ul {
		  margin: 2px 0 4px;
		  padding-left: 18px;
		}
		.dsh-kb-decision__diagnostic {
		  opacity: 0.8;
		}
		`;

		// client/config.css
		var config_default = ".dsh-kb-config {\n  /* \u4E0E kanban.css \u5927\u5706\u89D2\u5951\u7EA6\u5BF9\u9F50\uFF08DSH \u5361\u7247 16px\uFF09 */\n  --dsh-kb-config-border: var(--dsw-alias-border-l2, #333);\n  --dsh-kb-config-radius-lg: 16px;\n  --dsh-kb-config-radius-md: 10px;\n  --dsh-kb-config-input: var(--dsw-specific-input-major, rgba(127, 127, 127, 0.12));\n  padding: 16px;\n  font-size: 13px;\n}\n.dsh-kb-config__card { border: 1px solid var(--dsh-kb-config-border); border-radius: var(--dsh-kb-config-radius-lg); padding: 20px; margin-bottom: 16px; }\n.dsh-kb-config__card h3 { margin: 0 0 14px; }\n\n.dsh-kb-config input,\n.dsh-kb-config select {\n  box-sizing: border-box;\n  width: 100%;\n  padding: 8px 12px;\n  border: 1px solid var(--dsh-kb-config-border);\n  border-radius: var(--dsh-kb-config-radius-md);\n  background: var(--dsh-kb-config-input);\n  color: var(--dsw-alias-label-primary, inherit);\n  font: inherit;\n  transition: border-color 150ms ease, background-color 150ms ease;\n}\n.dsh-kb-config input:focus,\n.dsh-kb-config select:focus {\n  outline: none;\n  /* \u7126\u70B9/\u9009\u4E2D\u5F3A\u8C03\u8272\u8DDF\u968F\u4E3B\u9898\u524D\u666F\uFF08\u6D45\u8272=\u6697\u3001\u6697\u8272=\u767D\uFF09\uFF0C\u4E0E dsh settings \u8272\u7CFB\u4E00\u81F4 */\n  border-color: var(--dsw-alias-label-primary, currentColor);\n}\n\n/* DSH \u98CE\u683C\u4E0B\u62C9\uFF1Atrigger \u884C\uFF08\u503C + \u203A chevron\uFF09+ \u5F39\u51FA\u83DC\u5355\uFF08\u9009\u4E2D\u6253\u52FE\u3001hover \u9AD8\u4EAE\uFF09 */\n.dsh-kb-config__select { position: relative; min-width: 0; }\n.dsh-kb-config__select-trigger {\n  box-sizing: border-box;\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 8px;\n  width: 100%;\n  padding: 8px 12px;\n  border: 1px solid var(--dsh-kb-config-border);\n  border-radius: var(--dsh-kb-config-radius-md);\n  background: var(--dsh-kb-config-input);\n  color: var(--dsw-alias-label-primary, inherit);\n  font: inherit;\n  text-align: left;\n  cursor: pointer;\n  transition: border-color 150ms ease, background-color 150ms ease;\n}\n.dsh-kb-config__select-trigger:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12)); }\n.dsh-kb-config__select-trigger[aria-expanded='true'] { border-color: var(--dsw-alias-label-primary, currentColor); }\n.dsh-kb-config__select-placeholder { color: var(--dsw-alias-label-tertiary, #999); }\n.dsh-kb-config__select-trigger > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.dsh-kb-config__select-chevron { flex: 0 0 auto; display: inline-flex; color: var(--dsw-alias-label-tertiary, #999); }\n.dsh-kb-config__menu {\n  position: absolute;\n  z-index: 30;\n  top: calc(100% + 6px);\n  left: 0;\n  right: 0;\n  margin: 0;\n  padding: 6px;\n  list-style: none;\n  border: 1px solid var(--dsh-kb-config-border);\n  border-radius: var(--dsh-kb-config-radius-lg);\n  background: var(--dsw-alias-bg-layer-3, #222);\n  color: var(--dsw-alias-label-primary, inherit);\n  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.24);\n  max-height: 260px;\n  overflow: auto;\n}\n.dsh-kb-config__option {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 8px;\n  width: 100%;\n  padding: 8px 10px;\n  border: none;\n  border-radius: var(--dsh-kb-config-radius-md);\n  background: transparent;\n  color: inherit;\n  font: inherit;\n  text-align: left;\n  cursor: pointer;\n  transition: background-color 150ms ease;\n}\n.dsh-kb-config__option:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12)); }\n.dsh-kb-config__option[data-selected='true'] { color: var(--dsw-alias-state-business-primary, #4b7bff); }\n.dsh-kb-config__option > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: normal; word-break: break-word; }\n.dsh-kb-config__option-check { flex: 0 0 auto; display: inline-flex; }\n\n.dsh-kb-config__label { display: block; margin: 12px 0 6px; font-weight: 600; }\n.dsh-kb-config__help { color: var(--dsw-alias-label-secondary, #888); font-size: 12px; display: block; margin: 6px 0 0; }\n.dsh-kb-config__role { display: grid; grid-template-columns: 32px 1fr 1fr 1fr auto; gap: 10px; margin-bottom: 12px; align-items: center; }\n.dsh-kb-config__src { color: var(--dsw-alias-label-secondary, #888); font-size: 12px; white-space: nowrap; padding-left: 4px; }\n.dsh-kb-config__footer { display: flex; justify-content: flex-end; margin-top: 4px; }\n.dsh-kb-config__footer button {\n  padding: 6px 16px;\n  border: 1px solid var(--dsh-kb-config-border);\n  border-radius: var(--dsh-kb-config-radius-md);\n  background: transparent;\n  color: inherit;\n  font: inherit;\n  cursor: pointer;\n  transition: background-color 150ms ease;\n}\n.dsh-kb-config__footer button:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12)); }\n.dsh-kb-config__error { color: var(--dsw-alias-state-error-primary, #e5484d); }\n\n/* \u6A21\u578B\u94FE\u5361\uFF1A\u5BBF\u4E3B provider \u5361\u5C55\u5F00\u98CE\u2014\u2014\u89D2\u8272\u5934\u53EF\u6298\u53E0\u3001\u5B57\u6BB5 label \u5728\u4E0A + \u63A7\u4EF6\u5168\u5BBD\u3001\u964D\u7EA7\u4E3A\u6761\u76EE\u7EC4 */\n.dsh-kb-config__role-block { margin-bottom: 4px; }\n.dsh-kb-config__role-head {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  width: 100%;\n  padding: 10px 10px;\n  border: none;\n  border-radius: var(--dsh-kb-config-radius-md);\n  background: transparent;\n  color: inherit;\n  font: inherit;\n  text-align: left;\n  cursor: pointer;\n}\n.dsh-kb-config__role-head:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12)); }\n.dsh-kb-config__chevron { flex: 0 0 auto; display: inline-flex; color: var(--dsw-alias-label-tertiary, #999); transition: transform 150ms ease; }\n.dsh-kb-config__chevron--open { transform: rotate(90deg); }\n.dsh-kb-config__role-summary {\n  margin-left: auto;\n  color: var(--dsw-alias-label-secondary, #888);\n  font-size: 12px;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n/* \u5C55\u5F00\u4F53\u80CC\u666F\u8272\uFF1A\u4E0E\u6298\u53E0\u89D2\u8272\u5934\u5F62\u6210\u5757\u7EA7\u533A\u5206\uFF08\u540C\u5BBF\u4E3B\u8BBE\u7F6E\u5185\u5D4C\u9762\u677F\u5C42\u6B21\uFF09 */\n.dsh-kb-config__role-body {\n  padding: 12px 14px 16px;\n  margin: 8px 0 4px;\n  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08));\n  border-radius: var(--dsh-kb-config-radius-md);\n}\n.dsh-kb-config__group-label { display: block; margin: 10px 0 8px; font-weight: 600; }\n.dsh-kb-config__group-label:first-child { margin-top: 0; }\n.dsh-kb-config__field { display: block; margin: 0 0 10px; }\n.dsh-kb-config__field-label { display: block; margin: 0 0 6px; color: var(--dsw-alias-label-secondary, #888); font-size: 12px; }\n.dsh-kb-config__fb-group {\n  margin: 0 0 10px;\n  padding: 10px 12px;\n  border: 1px solid var(--dsh-kb-config-border);\n  border-radius: var(--dsh-kb-config-radius-md);\n}\n.dsh-kb-config__fb-head {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  margin: 0 0 8px;\n}\n.dsh-kb-config__fb-title { color: var(--dsw-alias-label-secondary, #888); font-size: 12px; }\n.dsh-kb-config__row-btn {\n  padding: 6px 10px;\n  border: 1px solid var(--dsh-kb-config-border);\n  border-radius: var(--dsh-kb-config-radius-md);\n  background: transparent;\n  color: inherit;\n  font: inherit;\n  font-size: 12px;\n  white-space: nowrap;\n  cursor: pointer;\n  transition: background-color 150ms ease;\n}\n.dsh-kb-config__row-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12)); }\n.dsh-kb-config__row-btn:disabled { opacity: 0.5; cursor: not-allowed; }\n.dsh-kb-config__role-actions { display: flex; gap: 8px; margin-top: 12px; }\n.dsh-kb-config__role--official {\n  display: flex;\n  gap: 10px;\n  align-items: center;\n  margin: 12px 0 0;\n  padding: 8px 10px;\n  border: 1px dashed var(--dsh-kb-config-border);\n  border-radius: var(--dsh-kb-config-radius-md);\n  color: var(--dsw-alias-label-secondary, #888);\n  font-size: 12px;\n}\n.dsh-kb-config__badge {\n  flex: 0 0 auto;\n  padding: 2px 8px;\n  border-radius: 999px;\n  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));\n  color: var(--dsw-alias-label-primary, inherit);\n  font-size: 12px;\n  white-space: nowrap;\n}\n.dsh-kb-config__muted { color: var(--dsw-alias-label-tertiary, #999); }\n";

		// client/index.ts
		var name = "kanban-board";
		var inject = ["slots", "sessions", "uiWorkspace"];
		function apply(ctx) {
		  setSessionsService(ctx.sessions);
		  const disposeSlashHints = registerSwarmSlashHints(ctx);
		  setSessionNavigator(() => ctx.uiWorkspace ?? null);
		  const connection = typeof ctx.get === "function" ? ctx.get("connection") : void 0;
		  const generation = connection?.generation;
		  const scope = generation && typeof generation.getSnapshot === "function" && typeof generation.subscribe === "function" ? createBoardConnectionScope(generation) : null;
		  const BoardView = scope ? createConnectionScopedKanbanTab(scope) : KanbanTab;
		  const ReceiptView = scope ? createConnectionScopedCompletionReceipt(scope) : CompletionReceipt;
		  let style = null;
		  let configStyle = null;
		  if (typeof document !== "undefined") {
		    style = document.head.querySelector("style[data-dsh-swarm]");
		    if (!style) {
		      style = document.createElement("style");
		      style.setAttribute("data-dsh-swarm", "");
		      style.textContent = kanban_default;
		      document.head.appendChild(style);
		    }
		    configStyle = document.head.querySelector("style[data-dsh-swarm-config]");
		    if (!configStyle) {
		      configStyle = document.createElement("style");
		      configStyle.setAttribute("data-dsh-swarm-config", "");
		      configStyle.textContent = config_default;
		      document.head.appendChild(configStyle);
		    }
		  }
		  ctx.slots.inject(
		    "conversation.view",
		    () => ctx.slots.register(
		      { name: "conversation.view", id: "kanban", order: 20, label: "\u770B\u677F" },
		      BoardView
		    )
		  );
		  ctx.slots.inject(
		    "settings.section",
		    () => ctx.slots.register(
		      { name: "settings.section", id: SWARM_CONFIG_NS, order: 30, label: "Swarm \u914D\u7F6E" },
		      ConfigSection
		    )
		  );
		  ctx.slots.inject(
		    "conversation.input.dock",
		    () => ctx.slots.register(
		      { name: "conversation.input.dock", id: "kanban-completion-receipt", order: 20 },
		      ReceiptView
		    )
		  );
		  return () => {
		    scope?.dispose();
		    disposeSlashHints();
		    if (style) style.remove();
		    if (configStyle) configStyle.remove();
		    setSessionsService(null);
		    setSessionNavigator(null);
		  };
		}

		return module.exports;
	}
});
