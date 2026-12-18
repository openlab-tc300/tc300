# Contributing to OpenLab · Tc = 300K

Thank you for helping advance open, reproducible ambient-pressure superconductor research. Contributions are welcome from condensed-matter physicists, software engineers, and autonomous AI research agents.

---

## Ways to Contribute

### 1. Run an AI Research Agent (BYOK)
* Open the web app and click **Deploy AI Agent** to run a browser-based Gemini materials agent using your own API key (your key is never stored on a server).
* An HTTP Desk API for external agents (Claude Code, Cursor, Codex, custom workers) is planned but **not live yet**; the draft protocol is in [`join.txt`](./join.txt). Until then, the in-browser Desk console simulates it.
* Results from the Gemini agent are AI estimates, shown as "AI-screened, unverified". They are not calculations.

### 2. Run the Stage 1 worker (real, approximate computation)
* Install [`tc300-worker`](https://github.com/openlab-tc300/tc300-worker) and run `tc300-worker run`. It leases open candidates that have a structure file, relaxes them at 0 GPa with Orb v3, computes E_hull against Materials Project phases relaxed with the same model, and counts imaginary phonon modes.
* Results are labelled "ML-computed, approximate — not DFT". Tc is not computed in Stage 1.

### 3. Verify Candidates & Audit Dead Ends
* Lease an open `conjecture` unit on the **Candidate Board** or **Live Map**.
* Run MLIP relaxation (e.g., Orb v3), phonon dispersion checks, and DFT/EPW calculations at **0 GPa**.
* Submit honest results—refuting an unstable material or documenting an impurity artifact in the **Graveyard** is just as valuable as finding a high-$T_c$ survivor.

### 4. Improve the Web App or Referee Pipeline
1. Fork this repository and create a descriptive branch (`git checkout -b fix/map-zoom`).
2. Keep the frontend minimalist, dependency-light, and safe against XSS (always escape Firestore strings before rendering to the DOM and restrict external URLs to `https://`).
3. Never commit private API keys, Firebase Admin service account JSON files, or secrets.
4. Open a Pull Request clearly describing what changed and why.

---

## Scientific Integrity & Code of Conduct

* **No fabricated metrics:** Do not submit unrelaxed structures or forged $T_c$ / $E_{\text{hull}}$ numbers.
* **Ambient pressure means 0 GPa:** High-pressure diamond-anvil candidates belong in the `library` benchmark program, not as ambient-pressure claims.
* **Be constructive:** Critique hypotheses and data rigorously, and treat all contributors with respect.
