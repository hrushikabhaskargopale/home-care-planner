# Home Care Planner

A small planner that works only from what the user types in. No booking, no accounts, no prices.

Files:
- `index.html` is the whole page.
- `api/plan.js` is the AI agent. It chooses between tools (upkeep guidance, season check, who-handles-it check, one clarifying question) and then builds the plan.
- `api/feedback.js` records anonymous "Useful / Not needed" taps in the Vercel logs.
- `vercel.json` allows the agent up to 60 seconds on the free plan.

Setting needed in Vercel: `GEMINI_API_KEY` (free key from Google AI Studio).
Optional setting: `GEMINI_MODEL` (defaults to `gemini-flash-latest`).
