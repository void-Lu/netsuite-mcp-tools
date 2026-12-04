import { log } from "node:console";
import { readFile } from "node:fs/promises";
import { exit } from "node:process";
import { Script } from "node:vm";

const readJson = async (path) => {
  const text = await readFile(path, "utf8");
  const value = JSON.parse(text);
  if (text.replace(/\r\n/g, "\n") !== JSON.stringify(value, null, 2) + "\n") throw new Error(path + " must use two-space JSON formatting.");
  return value;
};

const [pkg, lock] = await Promise.all([readJson("package.json"), readJson("package-lock.json")]);
if (pkg.version !== lock.version || pkg.version !== lock.packages?.[""]?.version) {
  throw new Error("package.json and package-lock.json versions must match.");
}

let html;
try {
  html = await readFile("docs/netsuite-mcp-setup-guide.html", "utf8");
} catch (error) {
  if (error.code === "ENOENT") {
    log("Documentation HTML checks skipped: docs/netsuite-mcp-setup-guide.html is not present; package versions and formatting passed.");
    exit(0);
  }
  throw error;
}

function elementContents(source, opening) {
  const tagName = /^<([a-z][\w:-]*)\b/i.exec(opening[0])?.[1];
  if (!tagName) return undefined;
  const tags = new RegExp("</?" + tagName + "\\b[^>]*>", "gi");
  tags.lastIndex = opening.index + opening[0].length;
  let depth = 1;
  for (let tag = tags.exec(source); tag; tag = tags.exec(source)) {
    if (/^<\//.test(tag[0])) depth -= 1;
    else if (!/\/>$/.test(tag[0])) depth += 1;
    if (depth === 0) return source.slice(opening.index + opening[0].length, tag.index);
  }
  return undefined;
}

function setupSteps(source) {
  const steps = [];
  for (const opening of source.matchAll(/<section\b[^>]*>/gi)) {
    const attributes = opening[0];
    if (!/\bclass="[^"]*\bstep\b/.test(attributes) || !/\bdata-cp="[^"]*"/.test(attributes)) continue;
    const contents = elementContents(source, opening);
    if (contents === undefined) throw new Error("An .step[data-cp] section is not closed.");
    steps.push(contents);
  }
  return steps;
}

function hasSvgWithinClass(source, className) {
  for (const opening of source.matchAll(/<([a-z][\w:-]*)\b[^>]*>/gi)) {
    const classes = /\bclass=["']([^"']*)["']/i.exec(opening[0])?.[1].split(/\s+/);
    if (!classes?.includes(className)) continue;
    const contents = elementContents(source, opening);
    if (contents !== undefined && /<svg\b/i.test(contents)) return true;
  }
  return false;
}

function validateGuide(source) {
  for (const [, script] of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) new Script(script);
  if (/#in-acct\b|#in-client\b/.test(source)) throw new Error("Setup guide contains an obsolete #in-acct or #in-client reference.");
  const steps = setupSteps(source);
  if (steps.length === 0) throw new Error("Setup guide has no .step[data-cp] sections.");
  for (const [index, step] of steps.entries()) {
    if (!hasSvgWithinClass(step, "node")) throw new Error("Step " + (index + 1) + " is missing .node svg.");
    if (!hasSvgWithinClass(step, "cp-box")) throw new Error("Step " + (index + 1) + " is missing .cp-box svg.");
  }
  return steps;
}

function assertRejected(source, description) {
  try {
    validateGuide(source);
  } catch {
    return;
  }
  throw new Error("Documentation checker self-test failed to reject a missing " + description + " SVG.");
}

const steps = validateGuide(html);
assertRejected(html.replace(/(<div class="node">[\s\S]*?)<svg\b[\s\S]*?<\/svg>/i, "$1"), ".node");
assertRejected(html.replace(/(<span class="cp-box">[\s\S]*?)<svg\b[\s\S]*?<\/svg>/i, "$1"), ".cp-box");
log("Documentation checks passed (" + steps.length + " setup steps; SVG negative checks passed).");
