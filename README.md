> **Consolidated into [Slid-Phi-Labs/slid-code](https://github.com/Slid-Phi-Labs/slid-code) at `public-edition/` on 2026-12-21.** This repo is archived; history preserved in the consolidation.

---

# Slid Code Voice - Public Edition

Slid Code is an empty box: a voice-first coding workspace that ships with no agents, accounts, files or history of its own. You fill it with your models, your connections and your projects. On first launch it creates an empty workspace under Slid-Code-Projects, and nothing leaves your machine until you connect a provider.

## Make it yours

| You bring | Where it goes |
|---|---|
| Your agents (models) | Model menu: OpenAI, Anthropic, any compatible endpoint, a local Ollama model, or the Codex CLI. Pick two for MMSW. |
| Your tools | Connections panel: any Streamable HTTP MCP server, or a REST API. Presets are public documentation servers only. |
| Your files | Open any folder or Git repository as the workspace, or drop files into Slid-Code-Projects. |
| Your tasks | Workspace → Conductor: one task per Git branch, reviewed before any merge. |
| Your accounts | GitHub through `gh auth login`, AWS through your profile, mail through the Mail panel, keys in your environment. |

Keys and mail credentials are protected with Windows DPAPI in your own profile. Conversations, the vault and the library live under `%LOCALAPPDATA%\SlidCodeClean` and are never part of this repository.

## Run from source

Use 64-bit Windows, Edge and Node.js 22 or newer. Install Git with a local commit identity for Conductor. Run these commands in the repository root.

```powershell
npm ci --ignore-scripts
npm test
node desktop-launch.mjs
```

Voice setup is optional. The Node tests use temporary workspaces. Browser and live voice tests are separate and require provider access. No credentials, workspace history, private certificates, dependency trees or installed runtimes are included.

## Connect your own accounts

Open a Git repository root and choose **Workspace → Conductor**. Create a task, then choose **Build** to send its intent to Slid Code in a separate Git worktree. **Open** lets you work manually or use Build while away. Review the diff and confirm a local fast-forward merge into the original branch. The original checkout must be clean and unchanged. Rejecting retains the branch and files. Nothing is pushed automatically.

Conductor uses the local TaskService and review engine in vendor/conductor. No Worker deployment or cloud account is required. Worktrees live under Slid-Code-Projects/Conductor by default. The review supports up to 60 changed text files and excludes hidden and sensitive paths. Use the original Git tools for binary or large changes. Existing GitDepot data is left untouched.

Use the model menu to connect a provider, a compatible endpoint or an installed Ollama model. Codex requires its own CLI installation and sign-in. For GitHub install Git and GitHub CLI, then use gh auth login. AWS uses the local AWS_PROFILE or default profile. GitLab and Tavily use GITLAB_TOKEN and TAVILY_API_KEY from your environment. Restart after changing environment variables. The Connections panel supports public MCP presets and custom Streamable HTTP servers. No account or provider credits are supplied.

For optional voice, install uv and run setup-voice.cmd. Configure LIVEKIT_API_KEY and LIVEKIT_API_SECRET in your user environment and reopen the app. Use the Quick, Natural, Patient or Manual setting for speech pauses. Connection tests and inference may cost money.

## Work together

Choose a primary model, then choose another in MMSW. Both receive conversation context and tool output. Each speaks in sequence. Use Solo to switch back. Responses come from the selected providers. Distinct model names cannot prove which weights a provider actually serves.

History stays encrypted in your Windows profile under SlidCodeClean until you delete a conversation. Delete removes local session state, including pending reviews. It cannot undo actions, remove project files, or revoke data already sent to providers. Close the window to let authorized work continue while the host and backend remain running. A restart cancels pending approvals. Pause stops after the current step. Manual review is the default. All actions permits commands with your OS permissions. Use it only for trusted projects.

Open Mail and configure each account separately using IMAP TLS on port 993 and SMTP TLS on port 465 or STARTTLS on 587. Providers must support an app password. Use a separate agent address. Incoming email is untrusted. The dedicated agent mail tools always require approval. Credentials are protected with Windows DPAPI.

Hover over files for metadata. Click to preview supporting text, images, PDFs or extracted Word text. Choose Open in new window to keep a document beside chat. Use Ask Slid Code to prepare a review request.

Never redistribute your configured workspace, credentials, environment files, or Windows profile.

Android pairing requires a separately provisioned companion app and a matching device certificate. No private device identity is included.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026 Slid Phi Labs, Inc. The Slid Phi Labs and Slid Code names and the SP logo are trademarks and are not licensed for reuse.
