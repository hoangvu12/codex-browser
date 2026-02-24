# Publish Guide

## 1) Initialize git

```bash
cd /mnt/c/Users/HP\ MEDIA/Desktop/nguyenvu/codex-browser
git init
git add .
git commit -m "Initial release: Codex Claude extension MCP bridge"
```

## 2) Create GitHub repo and push

```bash
git branch -M main
git remote add origin https://github.com/<your-user>/<your-repo>.git
git push -u origin main
```

## 3) What users should run

From Windows PowerShell (two commands):

```powershell
cd C:\path\to\repo
.\install-bridge.ps1 -Browser brave -HostMode both -Force
```

Or one line:

```powershell
cd C:\path\to\repo; .\install-bridge.ps1 -Browser brave -HostMode both -Force
```

For Chrome, replace `-Browser brave` with `-Browser chrome`.

Then configure Codex MCP using `examples/codex-config.toml`.
