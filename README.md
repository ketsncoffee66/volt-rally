# Volt Rally

## Run on your own computer (scores are kept)
1. Install Node.js (version 18 or newer) from https://nodejs.org
2. Unzip, open a terminal in the volt-rally folder, run:  node server.js
3. Put both phones on the same Wi-Fi and open the "Phones" address it prints.
   If a phone cannot connect, allow Node through the computer's firewall.

Keep the terminal open while playing. Scores and driver pictures are saved in data.json.

## Play from anywhere, with scores kept (free tiers)

### 1. Database (Upstash)
1. Sign up at https://console.upstash.com and create a Redis database (Free plan).
2. On the database page, find the REST section and copy
   UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (the standard token, NOT read-only).
Treat the token like a password. Never put it in a file you upload to GitHub.

### 2. Code (GitHub)
Create a repository and upload the CONTENTS of this folder
(server.js, package.json, README.md and the public folder).

### 3. Server (Render)
1. At https://render.com choose New > Web Service and pick the repository.
2. Build command: npm install     Start command: npm start     Instance type: Free
3. Under Environment, add the two UPSTASH values with exactly those names.
4. Deploy, then open the .onrender.com address on both phones.

Check: the bottom of the LEADERBOARD screen should say "Scores saved in the online database."
If it says "a file on the server", the two values are missing and scores will be lost.

### Limits
- Render free sleeps after 15 idle minutes; the first visit then takes about a minute.
- Upstash may archive a free database after 30 or more idle days. It emails warnings first,
  and the data can be restored from its console.
- Run only one copy of the server: rooms are held in its memory.
- Anyone with the address can play and change driver pictures, so share it with friends only.

## Two-player race
Phone 1: 2 PLAYERS > name > car > CREATE A ROOM.
Phone 2: 2 PLAYERS > name > enter the code > JOIN RACE.
Both tap I'M READY. The second player gets the other car.
