# Client Updates

Freelancers tell Claude what they finished. Claude sends the update here through MCP.
The freelancer edits and publishes it, and the client reads it (and comments) on a public link.
No AI inside this app: no AI keys, no AI calls. Claude does the writing from outside.

## Run locally
    npm install
    npm start        # http://localhost:3000/app

## Deploy on Render (free)
1. Push this folder to a GitHub repo.
2. Render > New > Web Service > pick the repo.
3. Build command: `npm install`   Start command: `npm start`
4. Environment: `NODE_ENV=production`
   (optional) `PUBLIC_URL=https://your-app.onrender.com`
5. Free-tier disk is wiped on restart. For lasting data, add a Disk mounted at `/data`
   and set `DB_PATH=/data/data.db` (or use Railway with a volume).

## Connect to Claude
1. Open `https://your-app.onrender.com/app`, sign up, and copy the private MCP URL under "Connect Claude".
2. In Claude: Settings > Connectors > Add custom connector. Paste the URL.
3. Try: "I finished the login page and started payments. Add an update for the Raj website project, and publish it."

## MCP tools
list_projects, create_project, add_update (draft by default, publish=true to go live), list_updates, get_comments
