import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const PREFERRED_SKILLS_ROOT = path.join(os.homedir(), ".agent", "skills");
const LEGACY_SKILLS_ROOT = path.join(os.homedir(), ".agents", "skills");
const OLD_SKILLS_ROOT = path.join(os.homedir(), "Skills");
const DEFAULT_OUTPUT_DIR = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "drafts-skills",
  "drafts-generated",
);
const DEFAULT_DRAFTS_TEMPLATES_DIR = path.join(
  os.homedir(),
  "Library",
  "Mobile Documents",
  "iCloud~com~agiletortoise~Drafts5",
  "Documents",
  "Library",
  "Templates",
  "agent-skills",
);
const DEFAULT_DRAFTS_SCRIPTS_DIR = path.join(
  os.homedir(),
  "Library",
  "Mobile Documents",
  "iCloud~com~agiletortoise~Drafts5",
  "Documents",
  "Library",
  "Scripts",
  "agent-skills",
);
const DEFAULT_MODEL = "claude-haiku-4-5";
const DEFAULT_MAX_TOKENS = 4096;
const PICKER_TEMPLATE_PATH = new URL("../templates/agent-skills/skill-picker.html", import.meta.url);

function parseArgs(argv) {
  const options = {
    skillsRoot: undefined,
    outputDir: DEFAULT_OUTPUT_DIR,
    draftsTemplatesDir: DEFAULT_DRAFTS_TEMPLATES_DIR,
    draftsScriptsDir: DEFAULT_DRAFTS_SCRIPTS_DIR,
    model: DEFAULT_MODEL,
    maxTokens: DEFAULT_MAX_TOKENS,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];

    if (arg === "--skills-root" && next) {
      options.skillsRoot = path.resolve(next);
      i += 1;
      continue;
    }

    if (arg === "--output-dir" && next) {
      options.outputDir = path.resolve(next);
      i += 1;
      continue;
    }

    if (arg === "--drafts-templates-dir" && next) {
      options.draftsTemplatesDir = path.resolve(next);
      i += 1;
      continue;
    }

    if (arg === "--drafts-scripts-dir" && next) {
      options.draftsScriptsDir = path.resolve(next);
      i += 1;
      continue;
    }

    if (arg === "--model" && next) {
      options.model = next.trim();
      i += 1;
      continue;
    }

    if (arg === "--max-tokens" && next) {
      options.maxTokens = Number.parseInt(next, 10);
      i += 1;
      continue;
    }

    if (arg === "--help") {
      printHelp();
      process.exit(0);
    }
  }

  return options;
}

function printHelp() {
  console.log(`Usage: node scripts/sync-drafts-skills.mjs [options]

Options:
  --skills-root <path>           Source skills directory (default: ~/.agent/skills, then ~/.agents/skills, then ~/Skills if present)
  --output-dir <path>            Local output directory (default: ~/Library/Application Support/drafts-skills/drafts-generated)
  --drafts-templates-dir <path>  Drafts iCloud template folder to update
  --drafts-scripts-dir <path>    Drafts iCloud scripts folder to update
  --model <name>                 Anthropic model alias for Drafts action
  --max-tokens <n>               max_tokens value for Anthropic quickPrompt
  --help                         Show this message
`);
}

function normalizeFrontmatterValue(value) {
  return value.trim().replace(/^['"]|['"]$/g, "");
}

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    return { frontmatter: {}, body: markdown };
  }

  const [, rawFrontmatter, body] = match;
  const frontmatter = {};

  for (const line of rawFrontmatter.split("\n")) {
    const keyValueMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyValueMatch) {
      continue;
    }

    const [, key, value] = keyValueMatch;
    frontmatter[key] = normalizeFrontmatterValue(value);
  }

  return { frontmatter, body };
}

async function findSkillFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const skillFiles = [];

  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);

    if (entry.isSymbolicLink()) {
      const stat = await fs.stat(entryPath);
      if (!stat.isDirectory()) {
        continue;
      }
    } else if (!entry.isDirectory()) {
      continue;
    }

    const skillFilePath = path.join(entryPath, "SKILL.md");
    try {
      await fs.access(skillFilePath);
      skillFiles.push(skillFilePath);
      continue;
    } catch {}

    skillFiles.push(...(await findSkillFiles(entryPath)));
  }

  return skillFiles;
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolveSkillsRoot(explicitPath) {
  if (explicitPath) {
    return path.resolve(explicitPath);
  }

  for (const candidate of [PREFERRED_SKILLS_ROOT, LEGACY_SKILLS_ROOT, OLD_SKILLS_ROOT]) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }

  return PREFERRED_SKILLS_ROOT;
}

function slugify(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "skill";
}

function buildSkillKey(filePath, folderName, title) {
  const base = slugify(folderName || title);
  const hash = crypto.createHash("sha1").update(filePath).digest("hex").slice(0, 8);
  return `${base}-${hash}`;
}

async function loadSkills(skillsRoot) {
  const skillFiles = await findSkillFiles(skillsRoot);

  const skills = await Promise.all(
    skillFiles.map(async (filePath) => {
      const markdown = await fs.readFile(filePath, "utf8");
      const { frontmatter, body } = parseFrontmatter(markdown);
      const folderName = path.basename(path.dirname(filePath));
      const title = frontmatter.name?.trim() || folderName;
      const description = frontmatter.description?.trim() || "No description provided.";
      const key = buildSkillKey(filePath, folderName, title);

      return {
        key,
        title,
        folderName,
        description,
        instructions: body.trim(),
        instructionFile: `${key}.txt`,
      };
    }),
  );

  return skills.sort((a, b) => {
    const titleComparison = a.title.localeCompare(b.title);
    return titleComparison !== 0 ? titleComparison : a.folderName.localeCompare(b.folderName);
  });
}

function escapeForTemplateLiteral(value) {
  return value.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
}

async function loadPickerHtmlTemplate() {
  return fs.readFile(PICKER_TEMPLATE_PATH, "utf8");
}

function buildStepOneRuntimeScript() {
  return `const range = editor.getSelectedRange();
const locationInRange = Array.isArray(range) ? range[0] : 0;
const lengthInRange = Array.isArray(range) ? range[1] : 0;
let inputText = editor.getSelectedText();
let location = locationInRange;
let length = lengthInRange;

if (!inputText || length === 0) {
  inputText = editor.getText();
  location = 0;
  length = inputText.length;
}

if (!inputText || !inputText.trim()) {
  context.cancel("The current draft is empty.");
}

draft.setTemplateTag("agent_skill_selection_text", inputText);
draft.setTemplateTag("agent_skill_selection_location", String(location));
draft.setTemplateTag("agent_skill_selection_length", String(length));
`;
}

function buildStepThreeRuntimeScript({ model, maxTokens }) {
  return `const MODEL = "${escapeForTemplateLiteral(model)}";
const MAX_TOKENS = ${maxTokens};
const SKILLS_INDEX_PATH = "/Library/Templates/agent-skills/skills-index.json";
const SKILLS_DIR_PATH = "/Library/Templates/agent-skills/skills";

function normalize(value) {
  return String(value || "").trim().toLowerCase();
}

function injectInput(instructions, input) {
  const outputRequirements = [
    "# FINAL OUTPUT REQUIREMENTS:",
    "",
    "- Return only the final transformed text.",
    "- Do not include headings, labels, or preamble text.",
    "- Do not write things like # OUTPUT, Output:, or explanatory notes.",
  ].join("\\n");

  if (/INPUT:\\s*$/.test(instructions)) {
    return \`\${instructions.replace(/INPUT:\\s*$/, \`INPUT:\\n\${input}\`)}\\n\\n\${outputRequirements}\`;
  }

  return \`\${instructions}\\n\\n# INPUT:\\n\\n\${input}\\n\\n\${outputRequirements}\`;
}

function buildFreeFormPrompt(request, input) {
  const instructions = [
    "You must apply the user's request to the text in INPUT.",
    "Do not answer the request abstractly.",
    "Do not describe what you would change.",
    "Return only a rewritten or transformed version of INPUT.",
    "If the request is ambiguous, make the smallest reasonable transformation that satisfies it.",
    "",
    "# USER REQUEST:",
    String(request || "").trim(),
    "",
    "Treat INPUT as the source text to edit.",
  ].join("\\n");

  return injectInput(instructions, input);
}

function loadSkillsIndex() {
  const fm = FileManager.createCloud();
  const raw = fm.readString(SKILLS_INDEX_PATH);

  if (!raw) {
    throw new Error(\`Could not read skills index at \${SKILLS_INDEX_PATH}.\`);
  }

  return JSON.parse(raw);
}

function loadSkillInstructions(instructionFile) {
  const fm = FileManager.createCloud();
  const skillPath = \`\${SKILLS_DIR_PATH}/\${instructionFile}\`;
  const raw = fm.readString(skillPath);

  if (!raw) {
    throw new Error(\`Could not read skill instructions at \${skillPath}.\`);
  }

  return raw;
}

function findSkill(skills, query) {
  const normalizedQuery = normalize(query);
  return skills.find((skill) => {
    return normalize(skill.title) === normalizedQuery || normalize(skill.folderName) === normalizedQuery;
  });
}

try {
  const selection = draft.getTemplateTag("agent_skill_selection_text") || "";
  const location = Number.parseInt(draft.getTemplateTag("agent_skill_selection_location") || "0", 10);
  const length = Number.parseInt(draft.getTemplateTag("agent_skill_selection_length") || "0", 10);
  const query = String(context.previewValues["agentSkillInput"] || "").trim();

  if (!selection.trim()) {
    context.cancel("Select some text first.");
  }

  if (!query) {
    context.cancel("No skill or prompt provided.");
  }

  const skills = loadSkillsIndex();
  const matchedSkill = findSkill(skills, query);
  const prompt = matchedSkill
    ? injectInput(loadSkillInstructions(matchedSkill.instructionFile), selection)
    : buildFreeFormPrompt(query, selection);

  const ai = new AnthropicAI();
  const result = ai.quickPrompt(prompt, {
    model: MODEL,
    max_tokens: MAX_TOKENS,
  });

  if (!result || !String(result).trim()) {
    throw new Error(ai.lastError || "Claude returned an empty response.");
  }

  editor.setTextInRange(location, length, result);
  editor.setSelectedRange(location, result.length);
  editor.activate();
} catch (error) {
  console.log(error && error.stack ? error.stack : error);
  context.fail(error instanceof Error ? error.message : String(error));
}
`;
}

function buildBootstrapScript(relativePath) {
  return `require("${relativePath}");
`;
}

function buildInstallGuide({ model }) {
  return `# Drafts Agent Skills Setup

The sync script generated the files below:

- \`drafts-agent-skill-step1.js\`
- \`drafts-agent-skill-step3.js\`
- \`agent-skills/agent-skill-step1-runtime.js\`
- \`agent-skills/agent-skill-step3-runtime.js\`
- \`agent-skills/skill-picker.html\`
- \`agent-skills/skills-index.json\`
- \`agent-skills/skills/*.txt\`

## What It Does

- Uses the current text selection in Drafts as input.
- Falls back to the full draft if no text is selected.
- Shows a simple HTML picker with filtered skill matches.
- Loads only the slim skill index up front; matched skill instructions are loaded on demand.
- Falls back to a free-form prompt when the typed text is not an exact skill match.
- Sends the prompt to Anthropic via Drafts' built-in \`AnthropicAI\` helper.
- Replaces the selected text, or the whole draft when nothing was selected, with the result.
- Uses Enter to choose the only remaining option and Escape to cancel.

## Create The Drafts Action

Create a new Drafts action with these three steps:

1. Script step
   Paste the contents of \`drafts-agent-skill-step1.js\`

2. HTML Preview step
   Template:
   \`[[template|agent-skills/skill-picker.html]]\`

   Hide interface:
   \`On\`

3. Script step
   Paste the contents of \`drafts-agent-skill-step3.js\`

After that one-time setup, future \`npm run sync:drafts\` runs update the real action code in Drafts' synced \`Library/Scripts/agent-skills/\` folder automatically. You should not need to re-paste the script steps unless you want to change the bootstrap itself.

## Notes

- The generated action defaults to model \`${model}\`.
- If you want the heavyweight model instead, edit the \`MODEL\` constant in step 3 to \`claude-opus-4-7\`.
- The HTML template, \`skills-index.json\`, and per-skill instruction files are copied into Drafts' iCloud templates folder, and the runtime scripts are copied into Drafts' iCloud scripts folder, so the same action can work on macOS and iOS once Drafts sync catches up.
- Drafts stores Anthropic credentials in its credentials system; the first run will prompt for an API key if needed.
`;
}

async function ensureDirectory(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function resetDirectory(dir) {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
}

async function writeFile(targetPath, content) {
  await ensureDirectory(path.dirname(targetPath));
  await fs.writeFile(targetPath, content, "utf8");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const skillsRoot = await resolveSkillsRoot(options.skillsRoot);
  const skills = await loadSkills(skillsRoot);
  const pickerHtml = await loadPickerHtmlTemplate();

  if (skills.length === 0) {
    throw new Error(`No SKILL.md files found under ${skillsRoot}`);
  }

  const repoTemplatesDir = path.join(options.outputDir, "agent-skills");
  const repoScriptsDir = path.join(options.outputDir, "agent-skills");
  const repoInstructionDir = path.join(repoTemplatesDir, "skills");
  const draftsInstructionDir = path.join(options.draftsTemplatesDir, "skills");
  const skillsIndex = skills.map(({ key, title, folderName, instructionFile }) => ({
    key,
    title,
    folderName,
    instructionFile,
  }));
  const skillsIndexJson = `${JSON.stringify(skillsIndex, null, 2).replace(/</g, "\\u003c")}\n`;
  const stepOneRuntimeScript = buildStepOneRuntimeScript();
  const stepThreeRuntimeScript = buildStepThreeRuntimeScript({
    model: options.model,
    maxTokens: options.maxTokens,
  });
  const stepOneBootstrapScript = buildBootstrapScript("agent-skills/agent-skill-step1-runtime.js");
  const stepThreeBootstrapScript = buildBootstrapScript("agent-skills/agent-skill-step3-runtime.js");
  const installGuide = buildInstallGuide({ model: options.model });

  await Promise.all([
    resetDirectory(repoInstructionDir),
    resetDirectory(draftsInstructionDir),
    fs.rm(path.join(repoTemplatesDir, "skills.json"), { force: true }),
    fs.rm(path.join(options.draftsTemplatesDir, "skills.json"), { force: true }),
  ]);

  await Promise.all([
    writeFile(path.join(repoTemplatesDir, "skill-picker.html"), pickerHtml),
    writeFile(path.join(repoTemplatesDir, "skills-index.json"), skillsIndexJson),
    writeFile(path.join(repoScriptsDir, "agent-skill-step1-runtime.js"), stepOneRuntimeScript),
    writeFile(path.join(repoScriptsDir, "agent-skill-step3-runtime.js"), stepThreeRuntimeScript),
    writeFile(path.join(options.outputDir, "drafts-agent-skill-step1.js"), stepOneBootstrapScript),
    writeFile(path.join(options.outputDir, "drafts-agent-skill-step3.js"), stepThreeBootstrapScript),
    writeFile(path.join(options.outputDir, "INSTALL_DRAFTS_ACTION.md"), installGuide),
    writeFile(path.join(options.draftsTemplatesDir, "skill-picker.html"), pickerHtml),
    writeFile(path.join(options.draftsTemplatesDir, "skills-index.json"), skillsIndexJson),
    writeFile(path.join(options.draftsScriptsDir, "agent-skill-step1-runtime.js"), stepOneRuntimeScript),
    writeFile(path.join(options.draftsScriptsDir, "agent-skill-step3-runtime.js"), stepThreeRuntimeScript),
    ...skills.flatMap((skill) => [
      {
        targetPath: path.join(repoInstructionDir, skill.instructionFile),
        content: `${skill.instructions}\n`,
      },
      {
        targetPath: path.join(draftsInstructionDir, skill.instructionFile),
        content: `${skill.instructions}\n`,
      },
    ]).map(({ targetPath, content }) => writeFile(targetPath, content)),
  ]);

  console.log(`Synced ${skills.length} skills from ${skillsRoot}`);
  console.log(`Generated Drafts assets in ${options.outputDir}`);
  console.log(`Updated Drafts templates in ${options.draftsTemplatesDir}`);
  console.log(`Updated Drafts scripts in ${options.draftsScriptsDir}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exit(1);
});
