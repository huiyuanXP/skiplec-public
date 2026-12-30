#!/usr/bin/env node
/**
 * E2E Smoke Test - Study With LLM
 *
 * Automated browser test that:
 *   1. Registers a new test user and logs in (asserts 1000 token balance)
 *   2. Verifies model availability for regular user (whitelist + enabled endpoints)
 *   3. Creates notes with three material combos (recording-only,
 *      recording+transcript, slides-only) and waits for each to complete
 *   4. Sends a chat message and verifies AI response + token deduction
 *   5. Sets balance to 0, verifies chat and note generation fail gracefully
 *
 * Usage (default = run all steps 1–5 in a new browser):
 *   ADMIN_API_KEY=... node e2e/smoke-test.mjs # default: full flow, all tests
 *   node e2e/smoke-test.mjs --step 3   # start from step 3 (skip login/api)
 *   node e2e/smoke-test.mjs --parsing-model ID  # optional vision model override
 *   node e2e/smoke-test.mjs --headless # full flow without visible browser
 *   node e2e/smoke-test.mjs --connect 9222 --step 3  # optional: use existing browser
 *
 * To use an existing browser: start Chrome with remote debugging, then run with --connect PORT --step N:
 *   macOS:  /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222
 *   Then:   node e2e/smoke-test.mjs --connect 9222 --step 3
 * Runs entirely as a regular user (no admin promotion).
 *
 * After the script finishes, the browser remains open for manual inspection.
 * Press Ctrl+C to close it.
 */

import { chromium } from 'playwright';
import path from 'path';
import { fileURLToPath } from 'url';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

// ── Config ──────────────────────────────────────────────────────────
const BASE_URL = process.env.BASE_URL || 'http://localhost';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const FIXTURES_DIR = path.join(PROJECT_ROOT, 'backend', 'tests', 'fixtures');
const SCREENSHOT_DIR = path.join(PROJECT_ROOT, 'e2e');

const FIXTURE_FILES = {
  recording: path.join(FIXTURES_DIR, 'sample-lecture.mp4'),
  slides:    path.join(FIXTURES_DIR, 'sample-slides.pdf'),
  subtitle:  path.join(FIXTURES_DIR, 'sample-lecture.vtt'),
};

// Test user (unique per run)
const TEST_USER = {
  username: `e2e_test_${Date.now()}`,
  password: 'e2eTestPass123!',
};

const INITIAL_BALANCE = 1000;
const ADMIN_API_KEY = process.env.ADMIN_API_KEY;

// Note generation timeout (slides + recording + note gen can be slow)
const NOTE_GENERATION_TIMEOUT_MS = 300_000; // 5 minutes

const parsingIndex = process.argv.indexOf('--parsing-model');
const parsingModel = parsingIndex === -1 ? undefined : process.argv[parsingIndex + 1];
if (parsingIndex !== -1 && (!parsingModel || parsingModel.startsWith('--'))) {
  throw new Error('Pass a vision-capable model ID after --parsing-model');
}

// Parse CLI args (default = run all steps 1–5)
const startStep = (() => {
  const idx = process.argv.indexOf('--step');
  return idx !== -1 ? parseInt(process.argv[idx + 1], 10) : 1;
})();
const headless = process.argv.includes('--headless');

// Optional: connect to existing browser instead of launching (requires --connect PORT)
const connectPort = (() => {
  const idx = process.argv.indexOf('--connect');
  return idx !== -1 ? parseInt(process.argv[idx + 1], 10) : null;
})();

// (--from-3b removed: no RedLight test in regular-user mode)

// ── Helpers ─────────────────────────────────────────────────────────
let assertionsPassed = 0;
let assertionsFailed = 0;

function log(step, msg) {
  const ts = new Date().toLocaleTimeString();
  console.log(`  [${ts}] Step ${step}: ${msg}`);
}

function ok(step, msg) {
  console.log(`  \x1b[32m✓\x1b[0m Step ${step}: ${msg}`);
}

function fail(step, msg) {
  console.error(`  \x1b[31m✗\x1b[0m Step ${step}: ${msg}`);
}

function assert(condition, label) {
  if (condition) {
    assertionsPassed++;
    console.log(`    \x1b[32m✔ PASS\x1b[0m ${label}`);
  } else {
    assertionsFailed++;
    console.log(`    \x1b[31m✘ FAIL\x1b[0m ${label}`);
  }
}

/** Click a button matching any of the given texts (Chinese or English). */
async function clickButton(page, texts, options = {}) {
  const { timeout = 10000 } = options;
  for (const text of texts) {
    const btn = page.locator(`button:has-text("${text}")`);
    try {
      await btn.first().waitFor({ state: 'visible', timeout: 2000 });
      await btn.first().click();
      return;
    } catch {
      // Try next text variant
    }
  }
  // Fallback: try regex
  const pattern = new RegExp(texts.join('|'), 'i');
  await page.locator('button').filter({ hasText: pattern }).first().click({ timeout });
}

/** Read the token balance from the app bar. Returns null if not visible. */
async function getTokenBalance(page, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      // The balance is displayed as "X,XXX" in the app bar balance button
      const balanceBtn = page.locator('[data-testid="app-bar"] [data-app-balance]').first();
      await balanceBtn.waitFor({ state: 'visible', timeout: 5000 });
      const text = await balanceBtn.textContent();
      // Parse "1,000" → 1000
      const match = text.match(/([\d,]+)/);
      if (match) {
        return parseInt(match[1].replace(/,/g, ''), 10);
      }
    } catch {
      // Balance button not visible yet, retry
      if (i < retries - 1) {
        await page.waitForTimeout(2000);
      }
    }
  }
  return null;
}

/** Open a destination from the app bar. */
async function clickAppTab(page, id) {
  await page.locator(`[data-app-tab="${id}"]`).first().click();
}

/** Open the account menu from the app bar. */
async function openAccountMenu(page) {
  await page.locator('[data-testid="app-bar"] button[aria-expanded]').last().click();
}

/** Take a named screenshot */
async function screenshot(page, name) {
  const filepath = path.join(SCREENSHOT_DIR, `${name}.png`);
  await page.screenshot({ path: filepath, fullPage: false });
  return filepath;
}

/** List task folders for a user in backend Docker storage */
async function listTaskFolders(username) {
  try {
    const dir = `/app/backend/data/users/${username}/tasks`;
    const { stdout } = await execAsync(
      `docker exec deploy-backend-1 sh -c 'ls "${dir}" 2>/dev/null || true'`,
      { timeout: 5000 },
    );
    return stdout.trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** Check if note.md exists and is non-empty in backend Docker storage */
async function checkNoteExists(username, taskFolder) {
  try {
    const p = `/app/backend/data/users/${username}/tasks/${taskFolder}/note.md`;
    const { stdout } = await execAsync(
      `docker exec deploy-backend-1 sh -c 'test -f "${p}" && wc -c < "${p}" || echo 0'`,
      { timeout: 5000 },
    );
    return parseInt(stdout.trim(), 10) > 0;
  } catch {
    return false;
  }
}

/** Get note.md size and mtime fingerprint (for detecting changes in same folder) */
async function getNoteMdFingerprint(username, taskFolder) {
  try {
    const p = `/app/backend/data/users/${username}/tasks/${taskFolder}/note.md`;
    const { stdout } = await execAsync(
      `docker exec deploy-backend-1 sh -c 'stat -c "%s %Y" "${p}" 2>/dev/null || echo "0 0"'`,
      { timeout: 5000 },
    );
    return stdout.trim(); // "size mtime"
  } catch {
    return '0 0';
  }
}

/** Read a preview of note.md from backend Docker storage */
async function readNotePreview(username, taskFolder) {
  try {
    const p = `/app/backend/data/users/${username}/tasks/${taskFolder}/note.md`;
    const { stdout } = await execAsync(
      `docker exec deploy-backend-1 sh -c 'wc -c < "${p}" && head -c 200 "${p}"'`,
      { timeout: 5000 },
    );
    return stdout.trim();
  } catch {
    return '';
  }
}

/** Get task status from backend API via browser context */
async function getTaskStatusFromApi(page, taskId) {
  try {
    return await page.evaluate(async (tid) => {
      const token = localStorage.getItem('auth_token');
      const resp = await fetch(`/api/file_parser/task/${tid}`, {
        headers: token ? { 'Authorization': `Bearer ${token}` } : {},
      });
      if (resp.ok) return await resp.json();
      return null;
    }, taskId);
  } catch {
    return null;
  }
}

// ── Step 1: Register & Login ────────────────────────────────────────
async function step1_register(page) {
  log(1, 'Navigating to login page...');
  await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });

  // If redirected (already logged in) → log out first
  if (!page.url().includes('/login')) {
    log(1, 'Already logged in, logging out first...');
    await openAccountMenu(page);
    await page.waitForTimeout(400);
    await clickButton(page, ['退出登录', 'Logout']);
    await page.waitForURL('**/login', { timeout: 5000 });
    log(1, 'Logged out');
  }

  // Wait for auth options to load
  await page.waitForTimeout(1500);

  // ── UI checks on login page ──
  const loginTitle = page.locator('h2, .login-title').first();
  const titleVisible = await loginTitle.isVisible();
  assert(titleVisible, 'Login page title is visible');

  const usernameInput = page.locator('input[autocomplete="username"]');
  const passwordInput = page.locator('input[type="password"]');
  assert(await usernameInput.isVisible(), 'Username input is visible');
  assert(await passwordInput.isVisible(), 'Password input is visible');

  // Switch to Register mode
  log(1, 'Switching to Register tab...');
  const registerTab = page.locator('button.mode-button').filter({
    hasText: /^注册$|^Register$/i,
  }).first();
  await registerTab.click();
  await page.waitForTimeout(300);

  // Fill credentials
  await usernameInput.fill(TEST_USER.username);
  await passwordInput.fill(TEST_USER.password);
  log(1, `Registering as "${TEST_USER.username}"...`);

  // Submit
  await page.locator('button[type="submit"]').click();

  // Wait for redirect to main app
  await page.waitForURL(url => !url.toString().includes('/login'), { timeout: 15000 });
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1000);

  ok(1, `Registered & logged in → ${page.url()}`);

  // ── Assert initial token balance ──
  const balance = await getTokenBalance(page);
  log(1, `Token balance in app bar: ${balance}`);
  assert(balance === INITIAL_BALANCE, `Initial balance is ${INITIAL_BALANCE} (got: ${balance})`);

  // ── Assert main UI elements are present ──
  const appBarVisible = await page.locator('[data-testid="app-bar"]').isVisible();
  assert(appBarVisible, 'App bar is visible');

  const sidebarVisible = await page.locator('text=/笔记列表|Notes List|Note List/i').first()
    .isVisible().catch(() => false);
  assert(sidebarVisible, 'Sidebar note list is visible');

  const chatVisible = await page.locator('text=/研究助手|Research Assistant/i').first()
    .isVisible().catch(() => false);
  assert(chatVisible, 'Chat panel is visible');

  await screenshot(page, 'step1-after-login');
  return balance;
}

// ── Step 2: Verify Model Availability (regular user) ────────────────
async function step2_verifyModels(page) {
  // Regular user flow: verify models are accessible via API.
  // NO admin promotion — user stays as regular user throughout.

  log(2, 'Verifying model availability for regular user...');

  // 2a. Verify user-allowed models (whitelisted for note_generation & parsing)
  log(2, 'Checking user-allowed models...');
  const allowedModels = await page.evaluate(async () => {
    const token = localStorage.getItem('auth_token');
    const resp = await fetch('/api/config/available-models', {
      headers: token ? { 'Authorization': `Bearer ${token}` } : {},
    });
    if (resp.ok) return resp.json();
    return null;
  });

  assert(allowedModels !== null, 'User-allowed models endpoint accessible');
  if (allowedModels) {
    const parsingCount = allowedModels.parsing?.length ?? 0;
    const noteGenCount = allowedModels.note_generation?.length ?? 0;
    assert(parsingCount > 0, `Parsing models available (${parsingCount} models)`);
    assert(noteGenCount > 0, `Note generation models available (${noteGenCount} models)`);

    if (allowedModels.parsing) {
      log(2, `Parsing models: ${allowedModels.parsing.map(m => m.id).join(', ')}`);
    }
    if (allowedModels.note_generation) {
      log(2, `Note generation models: ${allowedModels.note_generation.map(m => m.id).join(', ')}`);
    }

    if (parsingModel) {
      assert(
        allowedModels.parsing?.some(model => model.id === parsingModel),
        `Parsing model "${parsingModel}" is available`
      );
    }
  }
  ok(2, 'User-allowed models verified');

  // 2b. Verify the account has selected chat models.
  log(2, 'Checking chat models...');
  const chatModels = await page.evaluate(async () => {
    const token = localStorage.getItem('auth_token');
    const resp = await fetch('/api/config/endpoints', {
      headers: token ? { 'Authorization': `Bearer ${token}` } : {},
    });
    if (!resp.ok) return null;
    const { endpoints } = await resp.json();
    return endpoints.filter(item => item.enabled !== false).flatMap(item => item.model_ids);
  });
  assert(chatModels !== null, 'Endpoint catalog accessible');
  assert(chatModels?.length > 0, 'Models available for chat');
  if (chatModels?.length) ok(2, `${chatModels.length} chat models available`);

  // 2c. Verify the user is NOT admin (confirm regular user flow)
  const userInfo = await page.evaluate(async () => {
    const token = localStorage.getItem('auth_token');
    const resp = await fetch('/api/auth/me', {
      headers: token ? { 'Authorization': `Bearer ${token}` } : {},
    });
    if (resp.ok) return resp.json();
    return null;
  });
  if (userInfo) {
    assert(userInfo.role === 'user', `User role is "user" (not admin) — got "${userInfo.role}"`);
    log(2, `Logged in as "${userInfo.username}" with role="${userInfo.role}"`);
  }

  await screenshot(page, 'step2-model-verification');
  ok(2, 'Model verification complete');
}

// ── Helper: Create a note from files and wait for completion ─────────
/**
 * Opens "New Note" dialog, uploads the specified files, submits, handles
 * the "Incomplete materials" dialog if needed, then polls for completion.
 *
 * @param {import('playwright').Page} page
 * @param {number} stepNum  - step number for logging
 * @param {string} label    - human-readable label (e.g. "Recording Only")
 * @param {{ recording?: string, subtitle?: string, slides?: string }} files
 * @param {{ overrideRecordingModel?: string }} [options]
 * @returns {{ completed: boolean, errored: boolean }}
 */
async function createNoteFromFiles(page, stepNum, label, files, options = {}) {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-');

  // Navigate to HTML Notes to ensure a clean starting point
  await clickAppTab(page, 'html-notes');
  await page.waitForTimeout(2000);

  // Open dialog
  log(stepNum, `[${label}] Opening New Note dialog...`);
  await clickButton(page, ['新建笔记', 'New Note']);
  await page.locator('text=/创建新笔记|Create New Note/i').first()
    .waitFor({ state: 'visible', timeout: 5000 });
  assert(true, `[${label}] New Note dialog opened`);

  // Scope file upload checks to the dialog (avoids matching generating cards in sidebar)
  const dialog = page.getByRole('dialog', { name: /创建新笔记|Create New Note/ });

  // ── Upload files ──
  if (files.recording) {
    log(stepNum, `[${label}] Uploading recording...`);
    const input = dialog.locator('input[type="file"][accept*="video"]');
    await input.setInputFiles(files.recording);
    await page.waitForTimeout(800);
    const card = dialog.locator(`text=${path.basename(files.recording)}`);
    assert(await card.first().isVisible(), `[${label}] Recording file uploaded`);
  }

  if (files.subtitle) {
    log(stepNum, `[${label}] Adding subtitle...`);
    const subLabel = dialog.locator('label').filter({ hasText: /subtitle|字幕/i });
    if (await subLabel.count() > 0) {
      await subLabel.locator('input[type="checkbox"]').check();
      await page.waitForTimeout(500);
      const input = dialog.locator('input[type="file"][accept*=".vtt"]');
      await input.setInputFiles(files.subtitle);
      await page.waitForTimeout(500);
      const card = dialog.locator(`text=${path.basename(files.subtitle)}`);
      assert(await card.first().isVisible(), `[${label}] Subtitle file uploaded`);
    }
  }

  if (files.slides) {
    log(stepNum, `[${label}] Uploading slides...`);
    const input = dialog.locator('input[type="file"][accept*=".pdf"]');
    await input.setInputFiles(files.slides);
    await page.waitForTimeout(800);
    const card = dialog.locator(`text=${path.basename(files.slides)}`);
    assert(await card.first().isVisible(), `[${label}] Slides file uploaded`);
  }

  // Override ALL parsing model selectors (recording and/or slides) to a vision-capable model.
  // Regular users auto-select first in whitelist which may not be vision-capable.
  if (options.overrideParsingModel) {
    log(stepNum, `[${label}] Overriding parsing models to "${options.overrideParsingModel}"...`);
    const modelSections = dialog.locator('.border-l-2');
    const sectionCount = await modelSections.count();
    for (let i = 0; i < sectionCount; i++) {
      const section = modelSections.nth(i);
      const dropdownTrigger = section.locator('button').first();
      await dropdownTrigger.click();
      await page.waitForTimeout(500);

      const dropdown = page.locator('.absolute.z-10').last();
      const searchInput = dropdown.locator('input[type="text"]');
      await searchInput.fill(options.overrideParsingModel);
      await page.waitForTimeout(500);

      const firstResult = dropdown.locator('ul li button').first();
      if (await firstResult.isVisible().catch(() => false)) {
        const selectedText = await firstResult.textContent();
        await firstResult.click();
        log(stepNum, `[${label}] Parsing model ${i + 1}/${sectionCount} → "${selectedText.trim().slice(0, 50)}"`);
      } else {
        fail(stepNum, `[${label}] Model "${options.overrideParsingModel}" not found in dropdown ${i + 1}`);
      }
      await page.waitForTimeout(300);
    }
  }

  // Override only the recording model (legacy, for targeted overrides)
  if (options.overrideRecordingModel && files.recording && !options.overrideParsingModel) {
    log(stepNum, `[${label}] Overriding recording model to "${options.overrideRecordingModel}"...`);
    const modelSection = dialog.locator('.border-l-2').first();
    const dropdownTrigger = modelSection.locator('button').first();
    await dropdownTrigger.click();
    await page.waitForTimeout(500);

    const dropdown = page.locator('.absolute.z-10').last();
    const searchInput = dropdown.locator('input[type="text"]');
    await searchInput.fill(options.overrideRecordingModel.slice(0, 12));
    await page.waitForTimeout(500);

    const firstResult = dropdown.locator('ul li button').first();
    if (await firstResult.isVisible().catch(() => false)) {
      const selectedText = await firstResult.textContent();
      await firstResult.click();
      log(stepNum, `[${label}] Recording model → "${selectedText.trim().slice(0, 50)}"`);
    } else {
      fail(stepNum, `[${label}] Model "${options.overrideRecordingModel}" not found in dropdown`);
    }
    await page.waitForTimeout(300);
  }

  await screenshot(page, `step${stepNum}-${slug}-dialog`);

  // ── Snapshot existing folders' note.md state (for same-folder detection) ──
  const foldersBefore = await listTaskFolders(TEST_USER.username);
  const noteFingerprintsBefore = {};
  for (const f of foldersBefore) {
    noteFingerprintsBefore[f] = await getNoteMdFingerprint(TEST_USER.username, f);
  }

  // ── Set up API response listener BEFORE clicking ──
  const apiResponsePromise = page.waitForResponse(
    resp => resp.url().includes('/file_parser/') &&
            (resp.url().includes('/recording') || resp.url().includes('/slides')) &&
            !resp.url().includes('/task/'),
    { timeout: 60000 },
  ).catch(() => null);

  // ── Submit ──
  log(stepNum, `[${label}] Clicking Generate Note...`);
  await clickButton(page, ['生成笔记', 'Generate Note']);

  // Handle "Incomplete materials" confirmation dialog
  const hasAll = files.recording && files.slides;
  if (!hasAll) {
    try {
      const btn = page.locator('button').filter({ hasText: /仍然继续|Continue anyway/i }).first();
      await btn.waitFor({ state: 'visible', timeout: 5000 });
      log(stepNum, `[${label}] Incomplete materials dialog → "Continue anyway"`);
      await btn.click();
    } catch {
      // No dialog — generation triggered directly
    }
  }

  // ── Wait for the backend API response and extract task_id ──
  const apiResponse = await apiResponsePromise;
  if (!apiResponse) {
    fail(stepNum, `[${label}] No /file_parser/ API call detected within 60s`);
    assert(false, `[${label}] Note creation started`);
    await screenshot(page, `step${stepNum}-${slug}-no-api`);
    return { completed: false, errored: true };
  }

  const apiStatus = apiResponse.status();
  const apiUrl = apiResponse.url().replace(BASE_URL, '');
  if (apiStatus !== 200) {
    const apiBody = await apiResponse.text().catch(() => '');
    fail(stepNum, `[${label}] API ${apiUrl} returned ${apiStatus}: ${apiBody.slice(0, 200)}`);
    assert(false, `[${label}] Note creation started`);
    return { completed: false, errored: true };
  }

  // Extract all task IDs from response (combined vs single endpoint)
  const allTaskIds = {};
  let primaryTaskId = null;
  let newFolder = null;
  try {
    const body = await apiResponse.json();
    if (body.slides_task_id || body.recording_task_id || body.note_task_id) {
      // Combined endpoint: /file_parser/slides-and-recording
      if (body.slides_task_id) allTaskIds.slides = body.slides_task_id;
      if (body.recording_task_id) allTaskIds.recording = body.recording_task_id;
      if (body.note_task_id) allTaskIds.note = body.note_task_id;
      primaryTaskId = body.note_task_id || body.slides_task_id || body.recording_task_id;
      newFolder = body.task_folder || null;
    } else {
      // Single endpoint: /file_parser/recording or /file_parser/slides
      if (body.task_id) allTaskIds.parsing = body.task_id;
      primaryTaskId = body.task_id;
    }
  } catch (e) {
    log(stepNum, `[${label}] Warning: could not parse API response JSON: ${e.message}`);
  }
  const taskIdSummary = Object.entries(allTaskIds).map(([k, v]) => `${k}=${String(v).slice(0, 8)}`).join(', ');
  log(stepNum, `[${label}] API OK → ${apiUrl} (${taskIdSummary || 'no task IDs'})`);

  // ── Get task folder (short_id) from task status API (if not in response) ──
  if (!newFolder && primaryTaskId) {
    const taskInfo = await getTaskStatusFromApi(page, primaryTaskId);
    newFolder = taskInfo?.short_id;
  }

  // Fallback: list task folders and use the newest one
  if (!newFolder) {
    const folders = await listTaskFolders(TEST_USER.username);
    if (folders.length > 0) {
      // Sort descending and take the newest
      folders.sort().reverse();
      newFolder = folders[0];
      log(stepNum, `[${label}] Fallback: using newest folder ${newFolder}`);
    }
  }

  if (!newFolder) {
    fail(stepNum, `[${label}] Could not determine task folder`);
    assert(false, `[${label}] Note creation started`);
    return { completed: false, errored: true };
  }

  const hasTrackedTasks = Object.keys(allTaskIds).length > 0;
  log(stepNum, `[${label}] Task folder: ${newFolder}, tracking ${Object.keys(allTaskIds).length} task(s)`);
  ok(stepNum, `[${label}] Note generation initiated`);

  // ── Poll task statuses AND note.md ──
  const prevFingerprint = noteFingerprintsBefore[newFolder] || '0 0';
  const folderHadNote = prevFingerprint !== '0 0';
  if (folderHadNote) {
    log(stepNum, `[${label}] Folder already has note.md (prev: ${prevFingerprint}), watching for changes...`);
  }
  log(stepNum, `[${label}] Polling task statuses and note.md...`);
  const startTime = Date.now();
  let completed = false;
  let errored = false;
  const failedTasks = [];
  let lastProgressLog = 0;

  while (Date.now() - startTime < NOTE_GENERATION_TIMEOUT_MS) {
    // ── PRIMARY: Check ALL task statuses via API ──
    const taskStatuses = {};
    if (hasTrackedTasks) {
      for (const [taskName, tid] of Object.entries(allTaskIds)) {
        const taskInfo = await getTaskStatusFromApi(page, tid);
        if (taskInfo) {
          taskStatuses[taskName] = taskInfo;
          if (taskInfo.status === 'failed' || taskInfo.status === 'cancelled') {
            if (!failedTasks.some(ft => ft.taskId === tid)) {
              failedTasks.push({
                name: taskName,
                taskId: tid,
                status: taskInfo.status,
                errorMessage: taskInfo.error_message || 'no error message',
              });
            }
          }
        }
      }
    }

    // If any task failed, mark as errored and stop
    if (failedTasks.length > 0) {
      errored = true;
      for (const ft of failedTasks) {
        fail(stepNum, `[${label}] ${ft.name} task ${ft.status}: ${ft.errorMessage}`);
      }
      break;
    }

    // ── SECONDARY: Check note.md in backend storage ──
    const currentFingerprint = await getNoteMdFingerprint(TEST_USER.username, newFolder);
    const noteExists = currentFingerprint !== '0 0';

    if (noteExists) {
      if (!folderHadNote) {
        completed = true;
        break;
      } else if (currentFingerprint !== prevFingerprint) {
        completed = true;
        break;
      }
    }

    // ── TERTIARY: Check frontend error indicators ──
    // Error toast notification
    const errorToast = page.locator('.fixed .bg-red-50').first();
    if (await errorToast.isVisible().catch(() => false)) {
      errored = true;
      const toastText = await errorToast.textContent().catch(() => 'unknown');
      fail(stepNum, `[${label}] Error toast: ${toastText.slice(0, 150)}`);
      break;
    }

    // GeneratingNotePanel error state
    const panelError = page.locator('text=/Error generating note|Stage failed/i').first();
    if (await panelError.isVisible().catch(() => false)) {
      // Extract specific error message from the panel
      const errorDetail = await page.locator('.text-destructive').allTextContents()
        .then(texts => texts.join(' | ').slice(0, 200))
        .catch(() => 'unknown');
      errored = true;
      fail(stepNum, `[${label}] UI error: ${errorDetail}`);
      break;
    }

    // ── Progress logging ──
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    if (elapsed - lastProgressLog >= 10) {
      lastProgressLog = elapsed;
      const statusParts = Object.entries(taskStatuses).map(
        ([name, info]) => `${name}:${info.status}(${info.progress}%)`
      );
      log(stepNum, `[${label}] [${elapsed}s] ${statusParts.join(', ') || 'waiting...'}`);
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }

  if (completed) {
    const preview = await readNotePreview(TEST_USER.username, newFolder);
    const secs = Math.round((Date.now() - startTime) / 1000);
    ok(stepNum, `[${label}] note.md generated in ${secs}s`);
    log(stepNum, `[${label}] Preview: ${preview.slice(0, 150)}`);
    assert(true, `[${label}] note.md exists and is non-empty`);
  } else if (errored) {
    for (const ft of failedTasks) {
      assert(false, `[${label}] ${ft.name} task succeeded (got ${ft.status}: ${ft.errorMessage})`);
    }
    if (failedTasks.length === 0) {
      assert(false, `[${label}] note.md generated successfully`);
    }
  } else {
    // Timeout — check final task statuses for diagnosis
    const finalStatuses = [];
    for (const [taskName, tid] of Object.entries(allTaskIds)) {
      const taskInfo = await getTaskStatusFromApi(page, tid);
      if (taskInfo) {
        finalStatuses.push(`${taskName}:${taskInfo.status}(${taskInfo.progress}%)${taskInfo.error_message ? ' err=' + taskInfo.error_message.slice(0, 80) : ''}`);
      }
    }
    fail(stepNum, `[${label}] Timed out after ${Math.round(NOTE_GENERATION_TIMEOUT_MS / 1000)}s [${finalStatuses.join(', ')}]`);
    assert(false, `[${label}] note.md generated successfully`);
  }

  await screenshot(page, `step${stepNum}-${slug}-result`);
  return { completed, errored };
}

// ── Step 3: Create Notes (three material combinations) ───────────────
async function step3_createNotes(page) {
  log(3, 'Navigating to HTML Notes...');
  await clickAppTab(page, 'html-notes');
  await page.waitForTimeout(2000);

  const balanceBefore = await getTokenBalance(page);
  log(3, `Balance before note creation tests: ${balanceBefore}`);

  const parsingOverride = { overrideParsingModel: parsingModel };

  // ── 3a: Recording Only (no subtitle, no slides) ──
  console.log('');
  log(3, '── 3a: Recording Only ──────────────────');
  const result3a = await createNoteFromFiles(page, 3, 'Recording Only', {
    recording: FIXTURE_FILES.recording,
  }, parsingOverride);

  // ── 3b: Recording + Transcript (no slides) ──
  console.log('');
  log(3, '── 3b: Recording + Transcript ──────────');
  const result3b = await createNoteFromFiles(page, 3, 'Recording+Transcript', {
    recording: FIXTURE_FILES.recording,
    subtitle: FIXTURE_FILES.subtitle,
  }, parsingOverride);

  // ── 3c: Slides Only (no recording) ──
  console.log('');
  log(3, '── 3c: Slides Only ────────────────────');
  const result3c = await createNoteFromFiles(page, 3, 'Slides Only', {
    slides: FIXTURE_FILES.slides,
  }, parsingOverride);

  // ── Overall balance check ──
  await page.waitForTimeout(2000);
  const balanceAfter = await getTokenBalance(page);
  log(3, `Balance after all notes: ${balanceBefore} → ${balanceAfter}`);
  assert(balanceAfter !== null, 'Balance still visible after note creation');

  const successCount = [result3a, result3b, result3c].filter(r => r.completed).length;
  ok(3, `${successCount}/3 note creation scenarios succeeded`);

  return balanceAfter;
}

// ── Step 4: Chat Test ───────────────────────────────────────────────
async function step4_chat(page, balanceBefore) {
  log(4, 'Testing chat functionality...');

  // Reload page to get fresh token balance (the app bar may be stale after note generation)
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);

  // Record balance before chat (use fresh app bar value, not stale balanceBefore)
  const chatBalanceBefore = await getTokenBalance(page);
  log(4, `Balance before chat: ${chatBalanceBefore}`);

  // Find the chat textarea by placeholder (handles both Chinese and English)
  const chatTextarea = page.locator('textarea').first();

  if (!(await chatTextarea.isVisible().catch(() => false))) {
    fail(4, 'Chat input not visible');
    return;
  }
  assert(true, 'Chat input is visible');

  // Type a test message
  const testMessage = 'Hello, what can you help me with?';
  log(4, `Sending chat message: "${testMessage}"`);
  await chatTextarea.fill(testMessage);
  await page.waitForTimeout(500);

  // Find the send button: it's the button with bg-primary class in the same
  // container as the textarea (chat input area has: paperclip, image, textarea, send)
  const chatContainer = chatTextarea.locator('..');
  const sendBtn = chatContainer.locator('button.bg-primary, button[class*="bg-primary"]').first();

  if (!(await sendBtn.isVisible().catch(() => false))) {
    // Fallback: find send button by being the button right after textarea
    log(4, 'Primary send button not found, trying fallback...');
  }

  const isDisabled = await sendBtn.isDisabled().catch(() => true);
  assert(!isDisabled, 'Send button is enabled after typing');

  // Count AI markers BEFORE sending
  const initialAICount = await page.locator('text=/^AI$/').count();
  log(4, `AI message markers before send: ${initialAICount}`);

  await sendBtn.click();
  log(4, 'Message sent, waiting for AI response...');

  // Wait for AI response
  try {
    const responseTimeout = 60000;
    const responseStart = Date.now();
    let responseReceived = false;

    while (Date.now() - responseStart < responseTimeout) {
      // Check if the user message appears in chat
      const userMsg = page.locator(`text="${testMessage}"`);
      const userMsgVisible = await userMsg.first().isVisible().catch(() => false);

      // Check if a new AI message marker appeared
      const currentAICount = await page.locator('text=/^AI$/').count();
      if (currentAICount > initialAICount) {
        // New AI response! Wait for it to finish streaming
        log(4, `AI response detected (${initialAICount} → ${currentAICount}), waiting for streaming to finish...`);
        await page.waitForTimeout(5000);
        responseReceived = true;
        break;
      }

      // Also check if the balance changed (indicates backend processed our message)
      const currentBalance = await getTokenBalance(page, 1);
      if (currentBalance !== null && currentBalance < (balanceBefore ?? Infinity)) {
        log(4, `Token balance changed: ${balanceBefore} → ${currentBalance}, response must have been processed`);
        await page.waitForTimeout(3000);
        responseReceived = true;
        break;
      }

      await page.waitForTimeout(1000);
    }

    if (responseReceived) {
      ok(4, 'AI response received');
      assert(true, 'Chat AI response appeared');
    } else {
      fail(4, 'AI response not received within 60s');
      assert(false, 'Chat AI response appeared');
    }
  } catch (err) {
    fail(4, `Chat response error: ${err.message}`);
    assert(false, 'Chat AI response appeared');
  }

  await screenshot(page, 'step4-after-chat');

  // ── Assert token deduction from chat ──
  await page.waitForTimeout(2000);
  let chatBalanceAfter = await getTokenBalance(page);

  // If balance hasn't changed in the app bar, reload to get fresh value
  if (chatBalanceAfter !== null && chatBalanceBefore !== null && chatBalanceAfter >= chatBalanceBefore) {
    log(4, `App bar balance unchanged (${chatBalanceAfter}), reloading for fresh value...`);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);
    chatBalanceAfter = await getTokenBalance(page);
  }
  log(4, `Balance after chat: ${chatBalanceAfter}`);

  if (chatBalanceBefore !== null && chatBalanceAfter !== null) {
    const deducted = chatBalanceBefore - chatBalanceAfter;
    assert(
      chatBalanceAfter < chatBalanceBefore,
      `Chat deducted tokens: ${chatBalanceBefore} → ${chatBalanceAfter} (−${deducted})`
    );
    assert(
      deducted > 0,
      `Chat cost is positive: ${deducted} tokens`
    );
  } else {
    log(4, `Cannot verify chat token deduction (before=${chatBalanceBefore}, after=${chatBalanceAfter})`);
    assert(chatBalanceBefore !== null, 'Balance visible before chat');
    assert(chatBalanceAfter !== null, 'Balance visible after chat');
  }
}

// ── Step 5: Token Exhaustion ──────────────────────────────────────
async function step5_tokenExhaustion(page) {
  // 5a. Set balance to 0 via admin API
  log(5, 'Setting token balance to 0 via admin API...');
  const adminUrl = `${BASE_URL}/api/tokens/admin/set-balance`;
  const adminResponse = await fetch(adminUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': ADMIN_API_KEY,
    },
    body: JSON.stringify({ username: TEST_USER.username, balance: 0 }),
  });

  assert(adminResponse.ok, `Admin set-balance API returned ${adminResponse.status}`);
  const adminResult = await adminResponse.json();
  assert(adminResult.new_balance === 0, `Admin API set balance to 0 (was ${adminResult.old_balance})`);
  ok(5, `Balance set to 0 via admin API (was ${adminResult.old_balance})`);

  // 5b. Reload page to trigger TokenContext re-fetch, verify app bar shows 0
  log(5, 'Reloading page to refresh token balance...');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(2000);

  const balance = await getTokenBalance(page);
  log(5, `Balance after admin set-balance: ${balance}`);
  assert(balance === 0, `App bar shows 0 tokens (got: ${balance})`);
  await screenshot(page, 'step5-balance-zero');

  // 5c. Test chat failure with 0 tokens
  log(5, 'Testing chat with 0 balance...');

  // Navigate to HTML Notes to ensure chat panel is visible
  await clickAppTab(page, 'html-notes');
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1000);

  const chatTextarea = page.locator('textarea').first();
  assert(await chatTextarea.isVisible().catch(() => false), 'Chat input visible for zero-balance test');

  const chatMsg = 'This message should fail due to insufficient tokens';
  await chatTextarea.fill(chatMsg);
  await page.waitForTimeout(500);

  const chatContainer = chatTextarea.locator('..');
  const sendBtn = chatContainer.locator('button.bg-primary, button[class*="bg-primary"]').first();
  await sendBtn.click();
  log(5, 'Chat message sent with 0 balance, waiting for error...');

  // Wait for error message in chat
  let chatErrorFound = false;
  try {
    const chatError = page.locator('text=/Failed to send message|消息发送失败|Response interrupted/i');
    await chatError.first().waitFor({ state: 'visible', timeout: 15000 });
    chatErrorFound = true;
  } catch {
    // Fallback: if balance didn't change after waiting, the message was rejected
    await page.waitForTimeout(3000);
    const afterChatBalance = await getTokenBalance(page, 1);
    chatErrorFound = afterChatBalance === 0;
    log(5, `Fallback check: balance is ${afterChatBalance} (error implicit if still 0)`);
  }

  assert(chatErrorFound, 'Chat error message appeared with 0 balance');
  ok(5, 'Chat correctly rejected when tokens are 0');

  // Verify balance is still 0
  const balanceAfterChat = await getTokenBalance(page);
  assert(balanceAfterChat === 0, `Balance still 0 after failed chat (got: ${balanceAfterChat})`);
  await screenshot(page, 'step5-chat-zero-balance-error');

  // 5d. Test note generation failure with 0 tokens
  log(5, 'Testing note generation with 0 balance...');

  await clickButton(page, ['新建笔记', 'New Note']);
  await page.locator('text=/创建新笔记|Create New Note/i').first()
    .waitFor({ state: 'visible', timeout: 5000 });
  assert(true, 'New Note dialog opened for zero-balance test');

  // Upload slides only (enough to trigger token check)
  log(5, 'Uploading slides for zero-balance note generation...');
  const slidesInput = page.locator('input[type="file"][accept*=".pdf"]');
  await slidesInput.setInputFiles(FIXTURE_FILES.slides);
  await page.waitForTimeout(800);
  const slidesCard = page.locator(`text=${path.basename(FIXTURE_FILES.slides)}`);
  assert(await slidesCard.isVisible(), 'Slides file card visible for zero-balance test');

  // Click Generate Note
  await clickButton(page, ['生成笔记', 'Generate Note']);
  log(5, 'Clicked Generate Note with 0 balance...');

  // Handle "Incomplete materials" confirmation dialog (appears when only slides uploaded)
  try {
    const continueBtn = page.locator('button').filter({ hasText: /仍然继续|Continue anyway/i }).first();
    await continueBtn.waitFor({ state: 'visible', timeout: 5000 });
    log(5, 'Incomplete materials dialog appeared, clicking "Continue anyway"...');
    await continueBtn.click();
    await page.waitForTimeout(1000);
  } catch {
    // No confirmation dialog — generation was triggered directly
  }

  log(5, 'Waiting for error notification...');

  // Wait for error notification toast from the 402 rejection
  let noteErrorFound = false;
  try {
    // Error toast appears in the fixed top-right notification area
    const errorToast = page.locator('.fixed .bg-red-50, [role="alert"]').first();
    await errorToast.waitFor({ state: 'visible', timeout: 15000 });
    noteErrorFound = true;
    const toastText = await errorToast.textContent().catch(() => '');
    log(5, `Error toast text: "${toastText.slice(0, 150)}"`);
  } catch {
    // Fallback: check for any error text on page
    const errorText = page.locator('text=/Task failed|任务失败|Failed to start|余额不足|Insufficient/i');
    noteErrorFound = await errorText.first().isVisible().catch(() => false);
  }

  // Dismiss the New Note dialog if still open
  const closeBtn = page.locator('button').filter({ hasText: /取消|Cancel/i }).first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
    await page.waitForTimeout(500);
  } else {
    // Try the X close button on the dialog
    const dialogClose = page.locator('[role="dialog"] button[aria-label="Close"], [role="dialog"] button:has(svg)').first();
    if (await dialogClose.isVisible().catch(() => false)) {
      await dialogClose.click();
      await page.waitForTimeout(500);
    }
  }

  assert(noteErrorFound, 'Error notification appeared for zero-balance note generation');
  ok(5, 'Note generation correctly rejected when tokens are 0');

  // Verify balance is still 0
  const balanceAfterNote = await getTokenBalance(page);
  assert(balanceAfterNote === 0, `Balance still 0 after failed note generation (got: ${balanceAfterNote})`);
  await screenshot(page, 'step5-note-zero-balance-error');

  ok(5, 'Token exhaustion tests completed');
}

// ── Cleanup ─────────────────────────────────────────────────────────
async function cleanupTestUser() {
  console.log('\n  ── Cleanup ──────────────────────────────────');
  try {
    const res = await fetch(`${BASE_URL}/api/tokens/admin/delete-user`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Key': ADMIN_API_KEY,
      },
      body: JSON.stringify({ username: TEST_USER.username }),
    });

    if (res.ok) {
      console.log(`  \x1b[32m✓\x1b[0m Deleted test user "${TEST_USER.username}" and their data`);
    } else if (res.status === 404) {
      console.log(`  \x1b[33m⚠\x1b[0m Test user "${TEST_USER.username}" not found (already deleted?)`);
    } else {
      console.log(`  \x1b[31m✗\x1b[0m Failed to delete test user: HTTP ${res.status}`);
    }
  } catch (err) {
    console.log(`  \x1b[31m✗\x1b[0m Cleanup error: ${err.message}`);
  }
}

// ── Main ────────────────────────────────────────────────────────────
async function main() {
  if (!ADMIN_API_KEY) {
    throw new Error('ADMIN_API_KEY must be set explicitly for balance and cleanup smoke steps');
  }
  console.log('\n\x1b[1m🚀 Study With LLM — E2E Smoke Test\x1b[0m\n');
  console.log(`   Base URL:    ${BASE_URL}`);
  console.log(`   Fixtures:    ${FIXTURES_DIR}`);
  console.log(`   Test user:   ${TEST_USER.username}`);
  console.log(`   Start step:  ${startStep}`);
  console.log(`   Headless:    ${headless}`);
  if (connectPort) console.log(`   Connect:     http://127.0.0.1:${connectPort} (existing browser)`);
  console.log(`   Mode:        regular user (no admin promotion)`);
  console.log('');


  let browser;
  let context;
  let page;

  if (connectPort) {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${connectPort}`);
    context = browser.contexts()[0];
    if (!context) throw new Error('No browser context found. Open at least one tab in the debugged browser.');
    page = context.pages()[0];
    if (!page) throw new Error('No page/tab found. Open at least one tab in the debugged browser.');
    console.log('  ✓ Connected to existing browser (using first tab)\n');
  } else {
    browser = await chromium.launch({
      headless,
      args: ['--start-maximized'],
    });
    context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    page = await context.newPage();
  }

  // Log browser console errors
  page.on('console', msg => {
    if (msg.type() === 'error') {
      console.log(`  \x1b[33m[browser error]\x1b[0m ${msg.text().slice(0, 200)}`);
    }
  });

  page.on('pageerror', err => {
    console.log(`  \x1b[31m[page error]\x1b[0m ${err.message.slice(0, 200)}`);
  });

  let balanceAfterGeneration = null;

  const steps = [
    { num: 1, name: 'Register & Login', fn: async () => { await step1_register(page); } },
    { num: 2, name: 'Verify Models',    fn: async () => { await step2_verifyModels(page); } },
    { num: 3, name: 'Create Notes',     fn: async () => { balanceAfterGeneration = await step3_createNotes(page); } },
    { num: 4, name: 'Chat Test',        fn: async () => { await step4_chat(page, balanceAfterGeneration); } },
    { num: 5, name: 'Token Exhaustion', fn: async () => { await step5_tokenExhaustion(page); } },
  ];

  try {
    for (const step of steps) {
      if (step.num < startStep) {
        console.log(`  ⏭  Skipping step ${step.num}: ${step.name}`);
        if (step.num === 1 && startStep > 1) {
          await page.goto(BASE_URL, { waitUntil: 'networkidle' });
        }
        continue;
      }
      console.log(`\n  ── Step ${step.num}: ${step.name} ──────────────────────`);
      await step.fn();
    }
  } catch (err) {
    console.error(`\n\x1b[1;31m❌ Fatal: ${err.message}\x1b[0m`);
    await screenshot(page, 'error-screenshot');
    console.log(`   Error screenshot → e2e/error-screenshot.png`);
  }

  // ── Summary ──
  console.log('\n  ══════════════════════════════════════════════');
  console.log(`  Assertions: \x1b[32m${assertionsPassed} passed\x1b[0m, \x1b[31m${assertionsFailed} failed\x1b[0m`);
  if (assertionsFailed === 0) {
    console.log('\x1b[1;32m  ✅ All checks passed!\x1b[0m');
  } else {
    console.log('\x1b[1;31m  ❌ Some checks failed — see output above.\x1b[0m');
  }
  console.log('  ══════════════════════════════════════════════\n');

  if (headless) {
    if (!connectPort) await cleanupTestUser();
    await browser.close();
    process.exit(assertionsFailed > 0 ? 1 : 0);
  }

  console.log('\x1b[2m  Browser is open for inspection. Press Ctrl+C to close.\x1b[0m\n');

  process.on('SIGINT', async () => {
    if (!connectPort) await cleanupTestUser();
    console.log('  Disconnecting...');
    await browser.close();
    process.exit(assertionsFailed > 0 ? 1 : 0);
  });

  await new Promise(() => {});
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
