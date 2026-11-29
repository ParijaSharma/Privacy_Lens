# PrivacyLens — Setup & Verification Guide (Windows PowerShell)

This guide provides step-by-step Windows PowerShell instructions for a teammate or evaluator to install, configure, run, and verify **PrivacyLens** end to end without guessing.

---

## 1. Prerequisites & Software Versions

Ensure the following tools are installed on your Windows machine:
- **Node.js:** `v18.0.0+` (tested with `v22.19.0`) and **npm** `v9.0.0+` (tested with `v10.9.3`) — [https://nodejs.org/](https://nodejs.org/)
- **Ollama:** Local AI runtime (`http://localhost:11434`, tested with `v0.33.3`) — [https://ollama.com/](https://ollama.com/)
- **Google Chrome:** Latest stable version supporting Manifest V3 extensions
- **Git:** `2.30+` (tested with `2.45.2`)
- **Python (Optional):** `3.10+` (only required if running offline research dataset scripts in `scripts/`)

Verify your installed versions in Windows PowerShell:
```powershell
node -v
npm -v
ollama --version
git --version
```

---

## 2. Ollama Installation & Model Download (`qwen2.5:3b`)

PrivacyLens uses local **Ollama** with the **`qwen2.5:3b`** model (`num_ctx: 8192`) by default, tuned to run 100% on-device on a 4 GB VRAM GPU (e.g., NVIDIA RTX 2050).

1. Start the Ollama service (if not already running in the Windows system tray):
   ```powershell
   ollama serve
   ```
2. In a new PowerShell window, pull the required `qwen2.5:3b` model (~1.9 GB):
   ```powershell
   ollama pull qwen2.5:3b
   ```
3. Verify that `qwen2.5:3b` is installed:
   ```powershell
   ollama list
   ```

---

## 3. Environment Configuration & Dependency Installation

From the cloned repository root (`Privacy_Lens`):

```powershell
# 1. Enter the backend server directory
Set-Location -Path ".\server"

# 2. Create your local .env file from the safe template
Copy-Item -Path ".\.env.example" -Destination ".\.env"

# 3. Install exact locked Node.js dependencies
npm ci
```

### Default `server/.env` Configuration
`server/.env.example` works out of the box with local Ollama:
```ini
PORT=3000
AI_PROVIDER=ollama
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=qwen2.5:3b
OLLAMA_CONTEXT_LENGTH=8192

# Optional Manual Cloud Provider (Never used unless explicitly selected)
GEMINI_API_KEY=
GEMINI_MODEL=gemini-2.5-flash
```
> **Security Note:** Never commit `server/.env` or any API keys to Git.

---

## 4. Backend Startup & Automated Test Verification

### Start the Express Backend Server
```powershell
Set-Location -Path ".\server"
npm start
```
The backend binds to `http://localhost:3000`.

### Verify the Health Endpoint
In a second PowerShell window, run:
```powershell
Invoke-RestMethod -Uri "http://localhost:3000/api/health" -Method Get | ConvertTo-Json -Depth 5
```
Confirm that the output shows:
- `"status": "healthy"`
- `"defaultProvider": "ollama"`
- `"ollamaReachable": true`
- `"ollamaModelInstalled": true`

### Run Automated Tests
```powershell
Set-Location -Path ".\server"

# Run unit, mocked-LLM chunking, storage history, and Express route tests (38 tests)
npm test

# Run live Ollama (qwen2.5:3b) end-to-end tests across V1, V2, V3, and multi-chunk policies (5 tests)
npm run test:live
```

---

## 5. Loading the Chrome Extension (`extension/`)

1. Open **Google Chrome** and navigate to:
   ```text
   chrome://extensions/
   ```
2. Toggle **Developer mode** ON (top-right corner).
3. Click **Load unpacked** (top-left button).
4. Select the `extension` folder inside this repository (`<repo-root>\extension`).
5. Confirm that **PrivacyLens (`v0.2.0`)** appears as enabled with no errors.
6. Click the puzzle-piece **Extensions** icon in the Chrome toolbar and pin **PrivacyLens**.

---

## 6. How to Analyze a Privacy Policy & Use Local History

1. Navigate to any standard `http://` or `https://` webpage containing a privacy policy or terms of service (for example, `https://www.mozilla.org/en-US/privacy/websites/`).
2. Click the **PrivacyLens** toolbar icon to open the popup:
   - Verify the top-right status pill displays **Connected (Local)** (green).
   - Verify the **Current Webpage** card shows `Extracted (<N> chars)`.
3. Choose a prompt architecture:
   - **V1: Single-Pass Baseline** (`1` model call + deterministic post-hoc normalizer)
   - **V2: Three-Stage Chained Analysis** (`3` sequential model calls per chunk)
   - **V3: Four-Stage Verified Analysis (Default)** (`4` sequential model calls: V2 Stages 1–3 + Stage 4 Grounding & Verification Auditor on the same model)
4. Click **Analyze Current Page** (or click **Manual Paste** to paste policy text between `40` and `180,000` characters).
5. Review the structured plain-language report:
   - Verification status banner (`V1: Unverified Baseline`, `V2: Unverified Candidate`, or `V3: Verified by Stage 4`)
   - Executive summary and key takeaways
   - Data categories collected, purposes of processing, third-party disclosures, user rights & data retention, notable/concerning clauses (`Explicitly Stated Term` vs. `Potentially Concerning / Broad Wording`), and missing/unspecified information (`"Not specified"`), all backed by verbatim policy excerpts.
6. **Using Local History (`chrome.storage.local`):**
   - Completed analyses are automatically saved locally (up to `20` entries).
   - Closing and reopening the popup on the same URL automatically restores the saved analysis (`0` AI calls).
   - Click **History (`N`)** to view saved analyses from other websites, click **View Result** to restore any entry offline, click **Delete** to remove an individual entry, or click **Clear All** (with confirmation) to wipe local history.

---

## 7. How to Switch to Google Gemini Manually (Optional)

PrivacyLens **never** automatically switches to cloud AI if local Ollama fails. To use Google Gemini manually:

1. Obtain a Gemini API key from Google AI Studio and set it in `server/.env`:
   ```ini
   GEMINI_API_KEY=your_actual_gemini_api_key_here
   GEMINI_MODEL=gemini-2.5-flash
   ```
2. Restart the backend server (`npm start` in `server/`).
3. Open the PrivacyLens Chrome extension popup and change the **Inference Provider** dropdown from **Local AI: Ollama — Qwen2.5 3B** to **Cloud Fallback: Google Gemini — Gemini 2.5 Flash**.
4. Confirm the status pill shows **Connected (Cloud)** and the amber privacy notice indicates manual cloud selection before clicking **Analyze Current Page**.

---

## 8. Common Errors & Solutions

| Error / Symptom | Cause | Solution |
| :--- | :--- | :--- |
| Popup status pill shows **Offline** or `Backend Server Unreachable` | Express server is not running on port `3000`. | Open PowerShell, run `Set-Location .\server; npm start`, and click the status pill to re-check. |
| Popup status pill shows **Ollama Offline** or `OLLAMA_UNAVAILABLE` (`HTTP 503`) | Local Ollama daemon is not running at `http://localhost:11434`. | Run `ollama serve` in PowerShell or launch the Ollama desktop app. PrivacyLens will not silently switch to Gemini. |
| Popup status pill shows **Model Missing** or `OLLAMA_MODEL_NOT_FOUND` (`HTTP 404`) | `qwen2.5:3b` has not been downloaded into local Ollama. | Run `ollama pull qwen2.5:3b` and verify with `ollama list`. |
| `PROVIDER_NOT_CONFIGURED` (`HTTP 503`) when Gemini is selected | `GEMINI_API_KEY` is blank in `server/.env`. | Add `GEMINI_API_KEY` to `server/.env` and restart the backend, or switch the dropdown back to **Local AI: Ollama**. |
| `Restricted Page` or `Tab Access Restricted` badge in popup | Active tab is an internal `chrome://` page, New Tab, or Chrome Web Store page where Chrome blocks content scripts. | Navigate to a standard `http://` or `https://` policy page, or use **Manual Paste** inside the popup. |
| `EADDRINUSE: address already in use 127.0.0.1:3000` | Another terminal already has the Express backend running on port `3000`. | Use the already-running backend terminal or stop the existing Node process before starting a new one. |
