import React, { useEffect, useMemo, useRef, useState } from "react";

/**
 * Flashcards App
 *
 * Features:
 * - Multiple decks (folders). Each card belongs to one deck.
 * - Two users (daughters). Each user has independent progress stats.
 * - Rename each user in the UI.
 * - Study Mode with "Only Not Sure" filter and weighted shuffle.
 * - Merriam-Webster link for each card's word.
 * - Per-card stats table.
 * - Add/edit/delete cards.
 * - Import CSV into the current deck.
 * - Export CSV of the current deck.
 * - Backup & Restore ALL data (cards, decks, users, stats...) to a .json file.
 * - All data is stored locally in browser localStorage.
 *
 * localStorage keys:
 *  flashcards_decks_v1
 *  flashcards_cards_v1
 *  flashcards_stats_multi_v1
 *  flashcards_current_deck_v1
 *  flashcards_users_v1
 *  flashcards_current_user_v1
 */

const LS_DECKS = "flashcards_decks_v1";
const LS_CARDS = "flashcards_cards_v1";
const LS_STATS = "flashcards_stats_multi_v1";
const LS_CURRENT_DECK = "flashcards_current_deck_v1";
const LS_USERS = "flashcards_users_v1";
const LS_CURRENT_USER = "flashcards_current_user_v1";

// ---------- utils ----------

// generate a short random id
function uid() {
  return Math.random().toString(36).slice(2, 10);
}

// simple hook to mirror state <-> localStorage
function useLocalStorage(key, initialValue) {
  const [value, setValue] = useState(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : initialValue;
    } catch {
      return initialValue;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* ignore write errors */
    }
  }, [key, value]);

  return [value, setValue];
}

// CSV helpers
function escapeCSV(val) {
  const needsQuotes = /[",\n]/.test(val);
  const v = String(val).replace(/"/g, '""');
  return needsQuotes ? `"${v}"` : v;
}

// strip BOM and normalize fancy quotes -> normal quotes
function cleanLine(s) {
  if (!s) return "";
  s = s.replace(/^\uFEFF/, "");
  s = s.replace(/[“”]/g, '"');
  return s;
}

// choose best delimiter for a CSV-ish line
function detectDelimiter(sampleLine) {
  const candidates = [",", ";", "\t"];
  let best = ",";
  let bestCount = -1;
  for (const d of candidates) {
    const count = countDelimiter(sampleLine, d);
    if (count > bestCount) {
      best = d;
      bestCount = count;
    }
  }
  return best;
}

function countDelimiter(line, delim) {
  let count = 0;
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (line[i + 1] === '"') {
        i++;
        continue;
      }
      inQ = !inQ;
    } else if (!inQ && ch === delim) {
      count++;
    }
  }
  return count;
}

// split a delimited row into columns, honoring quotes
function parseDelimitedRow(row, delim) {
  const out = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (inQ) {
      if (ch === '"') {
        if (row[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQ = false;
        }
      } else {
        cur += ch;
      }
    } else {
      if (ch === '"') {
        inQ = true;
      } else if (ch === delim) {
        out.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
  }
  out.push(cur);
  return out;
}

/**
 * Decide which columns are front/back in imported CSV.
 * Accept headers like:
 *   front/back
 *   word/definition
 *   question/answer
 */
function detectFrontBackColumns(parsedRows) {
  if (!parsedRows.length) {
    return { frontIdx: -1, backIdx: -1, dataStart: 0 };
  }

  const firstRow = parsedRows[0].map((c) => (c || "").trim().toLowerCase());
  const FRONT_CANDIDATES = ["front", "term", "word", "question"];
  const BACK_CANDIDATES = ["back", "definition", "meaning", "answer"];

  let frontIdx = -1;
  let backIdx = -1;

  for (let i = 0; i < firstRow.length; i++) {
    const h = firstRow[i].replace(/\s+/g, "");
    if (FRONT_CANDIDATES.includes(h) && frontIdx === -1) {
      frontIdx = i;
    }
    if (BACK_CANDIDATES.includes(h) && backIdx === -1) {
      backIdx = i;
    }
  }

  const headerLooksLegit = frontIdx !== -1 || backIdx !== -1;
  if (headerLooksLegit) {
    if (frontIdx === -1) frontIdx = 0;
    if (backIdx === -1) backIdx = frontIdx === 0 ? 1 : 0;
    return { frontIdx, backIdx, dataStart: 1 };
  }

  // no obvious header -> just assume col0/col1 are word/definition
  return { frontIdx: 0, backIdx: 1, dataStart: 0 };
}

// pick next index weighted toward "unsure" cards
function weightedPickIndex(cardPool, statsForUser, currentCardId) {
  if (!cardPool.length) return 0;

  const weights = cardPool.map((c) => {
    const st = statsForUser[c.id] || {
      knownCount: 0,
      unsureCount: 0,
      lastOutcome: null,
    };
    let w = 1;
    w += 2 * st.unsureCount; // show weak cards more
    w -= 0.5 * st.knownCount; // show strong cards less
    if (st.lastOutcome === "unsure") w += 1.5; // recent struggle bonus
    if (c.id === currentCardId) w *= 0.6; // avoid exact repeat
    return Math.max(w, 0.5);
  });

  const total = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let i = 0; i < cardPool.length; i++) {
    r -= weights[i];
    if (r <= 0) return i;
  }
  return cardPool.length - 1;
}

// ---------- main App component ----------

export default function App() {
  // default users (your daughters)
  const defaultUsers = [
    { id: "user1", name: "Daughter A" },
    { id: "user2", name: "Daughter B" },
  ];

  // default single deck
  const defaultDecks = [{ id: "deck1", name: "Default Deck" }];

  // starter cards go in deck1
  const starterCards = [
    {
        id: uid(),
        deckId: "deck1",
        front: "abate",
        back: "to lessen; to reduce in degree or intensity",
    },
    {
        id: uid(),
        deckId: "deck1",
        front: "capricious",
        back: "impulsive and unpredictable",
    },
    {
        id: uid(),
        deckId: "deck1",
        front: "loquacious",
        back: "very talkative; chatty",
    },
    {
        id: uid(),
        deckId: "deck1",
        front: "placate",
        back: "to soothe or pacify; make less angry",
    },
  ];

  // persistent state
  const [decks, setDecks] = useLocalStorage(LS_DECKS, defaultDecks);
  const [cards, setCards] = useLocalStorage(LS_CARDS, starterCards);

  // stats is per user, per card:
  // stats[userId][cardId] = { knownCount, unsureCount, lastOutcome }
  const [stats, setStats] = useLocalStorage(LS_STATS, {});
  const [users, setUsers] = useLocalStorage(LS_USERS, defaultUsers);

  const [currentDeckId, setCurrentDeckId] = useLocalStorage(
    LS_CURRENT_DECK,
    "deck1"
  );
  const [currentUserId, setCurrentUserId] = useLocalStorage(
    LS_CURRENT_USER,
    "user1"
  );

  const [mode, setMode] = useState("manage"); // "manage" | "study"
  const [query, setQuery] = useState("");

  // which deck record are we on
  const currentDeck = decks.find((d) => d.id === currentDeckId);

  // stats for whichever daughter is active
  const statsForUser = stats[currentUserId] || {};

  // when switching into Study mode, clear search filter
  useEffect(() => {
    if (mode === "study") setQuery("");
  }, [mode]);

  // keep stats object in sync with cards/users:
  // - make sure every (user, card) pair exists
  // - delete stats for cards that no longer exist
  useEffect(() => {
    setStats((prev) => {
      const next = { ...prev };
      let changed = false;

      // ensure each user has a bucket
      for (const u of users) {
        if (!next[u.id]) {
          next[u.id] = {};
          changed = true;
        }
      }

      // ensure each user's bucket has each card
      for (const u of users) {
        for (const c of cards) {
          if (!next[u.id][c.id]) {
            next[u.id][c.id] = {
              knownCount: 0,
              unsureCount: 0,
              lastOutcome: null,
            };
            changed = true;
          }
        }
      }

      // prune removed cards
      for (const uId of Object.keys(next)) {
        for (const cardId of Object.keys(next[uId])) {
          if (!cards.find((c) => c.id === cardId)) {
            delete next[uId][cardId];
            changed = true;
          }
        }
      }

      return changed ? next : prev;
    });
  }, [cards, users, setStats]);

  // filter cards to current deck + search query
  const filteredCards = useMemo(() => {
    const q = query.trim().toLowerCase();
    return cards.filter((c) => {
      if (c.deckId !== currentDeckId) return false;
      if (!q) return true;
      return (
        c.front.toLowerCase().includes(q) ||
        c.back.toLowerCase().includes(q)
      );
    });
  }, [cards, currentDeckId, query]);

  // create a new deck
  function addDeck(deckName) {
    const name = deckName.trim();
    if (!name) return;
    const newDeck = { id: uid(), name };
    setDecks([...decks, newDeck]);
    setCurrentDeckId(newDeck.id);
  }

  // rename the active user
  function renameUser(userId, newName) {
    const clean = newName.trim();
    if (!clean) return;
    setUsers((old) =>
      old.map((u) => (u.id === userId ? { ...u, name: clean } : u))
    );
  }

  // ---- Backup all data into one JSON and download it
  function downloadData() {
    // we'll save the whole world so we can restore on another Chromebook
    const payload = {
      decks,
      cards,
      stats,
      users,
      currentDeckId,
      currentUserId,
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json;charset=utf-8;",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    a.href = url;
    a.download = `flashcards-backup-${stamp}.json`;

    a.click();
    URL.revokeObjectURL(url);
  }

  // ---- Load data from a backup .json file
  function uploadData(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const obj = JSON.parse(reader.result);

        if (!obj || typeof obj !== "object") {
          alert("Invalid backup file (not an object)");
          return;
        }

        if (obj.decks) setDecks(obj.decks);
        if (obj.cards) setCards(obj.cards);
        if (obj.stats) setStats(obj.stats);
        if (obj.users) setUsers(obj.users);
        if (obj.currentDeckId) setCurrentDeckId(obj.currentDeckId);
        if (obj.currentUserId) setCurrentUserId(obj.currentUserId);

        alert("Backup loaded successfully.");
      } catch (err) {
        console.error(err);
        alert("Could not read backup file.");
      }
    };
    reader.readAsText(file);
  }

  return (
    <div className="min-h-screen bg-white text-slate-900">
      <Header
        mode={mode}
        setMode={setMode}
        cardsCount={filteredCards.length}
        decks={decks}
        currentDeckId={currentDeckId}
        setCurrentDeckId={setCurrentDeckId}
        users={users}
        currentUserId={currentUserId}
        setCurrentUserId={setCurrentUserId}
      />

      <main className="mx-auto max-w-6xl p-6">
        {mode === "manage" ? (
          <Manager
            // deck / user info
            decks={decks}
            currentDeckId={currentDeckId}
            currentDeckName={currentDeck ? currentDeck.name : "Deck"}
            addDeck={addDeck}
            users={users}
            currentUserId={currentUserId}
            renameUser={renameUser}
            // cards / stats
            cards={cards}
            setCards={setCards}
            filteredCards={filteredCards}
            statsForUser={statsForUser}
            setStats={setStats}
            query={query}
            setQuery={setQuery}
            // backup / restore
            downloadData={downloadData}
            uploadData={uploadData}
          />
        ) : (
          <Study
            cards={filteredCards}
            statsForUser={statsForUser}
            setStats={setStats}
            currentUserId={currentUserId}
          />
        )}
      </main>

      <Footer />
    </div>
  );
}

// ---------- Header with deck + user pickers ----------

function Header({
  mode,
  setMode,
  cardsCount,
  decks,
  currentDeckId,
  setCurrentDeckId,
  users,
  currentUserId,
  setCurrentUserId,
}) {
  return (
    <header className="border-b border-slate-200 bg-slate-50">
      <div className="mx-auto flex max-w-6xl flex-col gap-3 p-4 md:flex-row md:items-center md:justify-between">
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl font-semibold tracking-tight">
            Flashcards
          </h1>
          <div className="text-xs text-slate-500">
            {cardsCount} cards in this deck
          </div>
        </div>

        <div className="flex flex-col gap-2 md:flex-row md:items-center md:gap-4">
          {/* Deck selector */}
          <div className="flex items-center gap-2">
            <label className="text-xs text-slate-600">Deck:</label>
            <select
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm focus:outline-none"
              value={currentDeckId}
              onChange={(e) => setCurrentDeckId(e.target.value)}
            >
              {decks.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </div>

          {/* User selector */}
          <div className="flex items-center gap-2">
            <label className="text-xs text-slate-600">User:</label>
            <select
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm focus:outline-none"
              value={currentUserId}
              onChange={(e) => setCurrentUserId(e.target.value)}
            >
              {users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          </div>

          {/* Mode toggle */}
          <button
            onClick={() => setMode(mode === "manage" ? "study" : "manage")}
            className="rounded-2xl border border-slate-300 bg-white px-4 py-2 text-sm font-medium shadow-sm hover:bg-white"
          >
            {mode === "manage" ? "Study Mode" : "Manage Cards"}
          </button>
        </div>
      </div>
    </header>
  );
}

// ---------- Manager screen ----------

function Manager({
  decks,
  currentDeckId,
  currentDeckName,
  addDeck,
  users,
  currentUserId,
  renameUser,
  cards,
  setCards,
  filteredCards,
  statsForUser,
  setStats,
  query,
  setQuery,
  downloadData,
  uploadData,
}) {
  const [draftFront, setDraftFront] = useState("");
  const [draftBack, setDraftBack] = useState("");
  const [newDeckName, setNewDeckName] = useState("");
  const [newUserName, setNewUserName] = useState(
    () => users.find((u) => u.id === currentUserId)?.name || ""
  );

  // keep rename field synced with dropdown
  useEffect(() => {
    const active = users.find((u) => u.id === currentUserId);
    setNewUserName(active ? active.name : "");
  }, [currentUserId, users]);

  function handleAddDeck() {
    if (!newDeckName.trim()) return;
    addDeck(newDeckName.trim());
    setNewDeckName("");
  }

  // add a card to this deck
  function addCard() {
    if (!draftFront.trim() || !draftBack.trim()) return;
    const newCard = {
      id: uid(),
      deckId: currentDeckId,
      front: draftFront.trim(),
      back: draftBack.trim(),
    };
    setCards([newCard, ...cards]);

    // init stats for this new card for both users
    setStats((prev) => {
      const next = { ...prev };
      for (const u of users) {
        if (!next[u.id]) next[u.id] = {};
        next[u.id][newCard.id] = {
          knownCount: 0,
          unsureCount: 0,
          lastOutcome: null,
        };
      }
      return next;
    });

    setDraftFront("");
    setDraftBack("");
  }

  function updateCard(id, updates) {
    setCards(cards.map((c) => (c.id === id ? { ...c, ...updates } : c)));
  }

  function removeCard(id) {
    setCards(cards.filter((c) => c.id !== id));
    setStats((prev) => {
      const next = { ...prev };
      for (const uId of Object.keys(next)) {
        if (next[uId][id]) {
          delete next[uId][id];
        }
      }
      return next;
    });
  }

  // reset stats in THIS DECK for THIS USER only
  function resetStatsForUserAndDeck() {
    setStats((prev) => {
      const next = { ...prev };
      if (!next[currentUserId]) next[currentUserId] = {};
      for (const c of filteredCards) {
        next[currentUserId][c.id] = {
          knownCount: 0,
          unsureCount: 0,
          lastOutcome: null,
        };
      }
      return next;
    });
  }

  // rename active user (daughter)
  function handleRenameUser() {
    if (!newUserName.trim()) return;
    renameUser(currentUserId, newUserName.trim());
  }

  // Export current deck (words + that user's stats)
  function exportCSV() {
    const header = "front,back,knownCount,unsureCount,lastOutcome,deckName\n";
    const body = filteredCards
      .map((c) => {
        const st = statsForUser[c.id] || {
          knownCount: 0,
          unsureCount: 0,
          lastOutcome: "",
        };
        return [
          escapeCSV(c.front),
          escapeCSV(c.back),
          st.knownCount ?? 0,
          st.unsureCount ?? 0,
          st.lastOutcome ?? "",
          escapeCSV(currentDeckName),
        ].join(",");
      })
      .join("\n");

    const blob = new Blob([header + body], {
      type: "text/csv;charset=utf-8;",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${currentDeckName || "deck"}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Import cards from CSV into this deck
  function importCSV(file) {
    const reader = new FileReader();
    reader.onload = () => {
      let text = String(reader.result || "");

      const rawLines = text.split(/\r?\n/).map(cleanLine);
      const lines = rawLines.filter((ln) => ln.trim().length > 0);
      if (!lines.length) {
        alert("Import failed: file is empty.");
        return;
      }

      const delim = detectDelimiter(lines[0]);
      const parsedRows = lines.map((ln) => parseDelimitedRow(ln, delim));

      const { frontIdx, backIdx, dataStart } = detectFrontBackColumns(
        parsedRows
      );
      if (frontIdx === -1 || backIdx === -1) {
        alert(
          "Import failed: couldn't detect columns for front/back. Try headers like 'word,definition'."
        );
        return;
      }

      const newCards = [];
      let skipped = 0;
      for (let i = dataStart; i < parsedRows.length; i++) {
        const row = parsedRows[i];
        if (!row || !row.length) {
          skipped++;
          continue;
        }
        const front = (row[frontIdx] || "").trim();
        const back = (row[backIdx] || "").trim();
        if (!front || !back) {
          skipped++;
          continue;
        }
        newCards.push({
          id: uid(),
          deckId: currentDeckId,
          front,
          back,
        });
      }

      if (!newCards.length) {
        alert(
          "No valid rows found. Need at least 2 columns with word + definition."
        );
        return;
      }

      // push to state
      setCards((prevCards) => [...newCards, ...prevCards]);

      // init stats for all new cards for both users
      setStats((prevStats) => {
        const next = { ...prevStats };
        for (const u of users) {
          if (!next[u.id]) next[u.id] = {};
          for (const c of newCards) {
            next[u.id][c.id] = {
              knownCount: 0,
              unsureCount: 0,
              lastOutcome: null,
            };
          }
        }
        return next;
      });

      alert(
        `Import complete: added ${newCards.length} cards${
          skipped ? `, skipped ${skipped} rows` : ""
        }.`
      );
    };
    reader.readAsText(file);
  }

  return (
    <div className="space-y-8">
      {/* Deck tools */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="font-semibold text-slate-800 text-sm mb-2">
          Deck tools
        </div>
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:gap-4">
          <div className="text-sm text-slate-600">
            Current deck:{" "}
            <span className="font-medium text-slate-900">
              {currentDeckName}
            </span>
          </div>
          <div className="flex gap-2">
            <input
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-300"
              placeholder="New deck name"
              value={newDeckName}
              onChange={(e) => setNewDeckName(e.target.value)}
            />
            <button
              onClick={handleAddDeck}
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm hover:bg-slate-50"
            >
              + Add Deck
            </button>
          </div>
        </div>
      </section>

      {/* User tools */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="font-semibold text-slate-800 text-sm mb-2">
          User tools
        </div>
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:gap-4">
          <div className="text-sm text-slate-600">
            Active user:{" "}
            <span className="font-medium text-slate-900">
              {users.find((u) => u.id === currentUserId)?.name ||
                "(unknown user)"}
            </span>
          </div>

          <div className="flex gap-2">
            <input
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-slate-300"
              placeholder="Rename active user"
              value={newUserName}
              onChange={(e) => setNewUserName(e.target.value)}
            />
            <button
              onClick={handleRenameUser}
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm hover:bg-slate-50"
              title="Change this user's display name everywhere"
            >
              Rename User
            </button>
          </div>

          <button
            onClick={resetStatsForUserAndDeck}
            className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm hover:bg-slate-50 md:ml-auto"
            title="Reset stats for this user in this deck"
          >
            Reset Stats (this user / this deck)
          </button>
        </div>
      </section>

      {/* Add new card row */}
      <section className="grid gap-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm md:grid-cols-2">
        <input
          className="w-full rounded-xl border border-slate-300 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-slate-300"
          placeholder="Front (word / question)"
          value={draftFront}
          onChange={(e) => setDraftFront(e.target.value)}
        />
        <div className="flex gap-2">
          <input
            className="w-full rounded-xl border border-slate-300 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-slate-300"
            placeholder="Back (definition / answer)"
            value={draftBack}
            onChange={(e) => setDraftBack(e.target.value)}
          />
          <button
            onClick={addCard}
            className="whitespace-nowrap rounded-xl bg-slate-900 px-4 py-2 text-white shadow hover:opacity-95"
          >
            + New Card
          </button>
        </div>
      </section>

      {/* Search / Import / Export */}
      <section className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <input
          className="w-full rounded-xl border border-slate-300 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-slate-300"
          placeholder="Search cards in this deck…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />

        <div className="flex flex-wrap items-center gap-2">
          <label className="cursor-pointer rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm hover:bg-slate-50">
            Import CSV
            <input
              type="file"
              accept=".csv,.tsv,.txt"
              className="hidden"
              onChange={(e) =>
                e.target.files && importCSV(e.target.files[0])
              }
            />
          </label>

          <button
            onClick={exportCSV}
            className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm hover:bg-slate-50"
          >
            Export CSV
          </button>
        </div>
      </section>

      {/* Backup & Restore */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="font-semibold text-slate-800 text-sm mb-2">
          Backup &amp; Restore
        </div>

        <p className="text-xs text-slate-600 mb-3 leading-relaxed">
          This saves EVERYTHING (decks, cards, both users, and progress)
          to a .json file. Put that file in Google Drive. On a Chromebook,
          open this site, click "Restore from file", pick that file, and all
          progress comes back.
        </p>

        <div className="flex flex-col gap-3 md:flex-row md:items-center md:gap-4">
          <button
            onClick={downloadData}
            className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm hover:bg-slate-50"
          >
            Download backup
          </button>

          <label className="cursor-pointer rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm hover:bg-slate-50">
            Restore from file
            <input
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                if (e.target.files && e.target.files[0]) {
                  uploadData(e.target.files[0]);
                }
              }}
            />
          </label>
        </div>
      </section>

      {/* Table of cards */}
      <CardTable
        cards={filteredCards}
        statsForUser={statsForUser}
        onUpdate={updateCard}
        onDelete={removeCard}
      />

      <div className="text-xs text-slate-500">
        Each daughter is tracked separately. "Only Not Sure" in Study Mode
        focuses on her weak cards.
      </div>
    </div>
  );
}

// ---------- Card table / editor ----------

function CardTable({ cards, statsForUser, onUpdate, onDelete }) {
  if (!cards.length) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-300 p-10 text-center text-slate-500">
        No cards in this deck yet. Add some above or import a CSV.
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-2xl border border-slate-200 shadow-sm">
      <table className="w-full table-fixed border-collapse">
        <thead className="bg-slate-50">
          <tr>
            <th className="w-1/3 px-4 py-3 text-left text-sm font-semibold text-slate-600">
              Front
            </th>
            <th className="w-1/2 px-4 py-3 text-left text-sm font-semibold text-slate-600">
              Back
            </th>
            <th className="w-[120px] px-4 py-3 text-right text-sm font-semibold text-slate-600">
              Stats
            </th>
            <th className="w-[80px] px-4 py-3 text-right text-sm font-semibold text-slate-600">
              Actions
            </th>
          </tr>
        </thead>
        <tbody>
          {cards.map((c) => {
            const st =
              statsForUser[c.id] || {
                knownCount: 0,
                unsureCount: 0,
                lastOutcome: null,
              };
            return (
              <tr key={c.id} className="border-t border-slate-100">
                <td className="px-4 py-3 align-top">
                  <EditableText
                    value={c.front}
                    onChange={(v) => onUpdate(c.id, { front: v })}
                  />
                </td>
                <td className="px-4 py-3 align-top">
                  <EditableText
                    value={c.back}
                    onChange={(v) => onUpdate(c.id, { back: v })}
                  />
                </td>
                <td className="px-4 py-3 text-right align-top text-sm text-slate-600">
                  <div>
                    Known:{" "}
                    <span className="text-emerald-700 font-medium">
                      {st.knownCount}
                    </span>
                  </div>
                  <div>
                    Not sure:{" "}
                    <span className="text-amber-700 font-medium">
                      {st.unsureCount}
                    </span>
                  </div>
                  <div className="text-xs">
                    Last: {st.lastOutcome ?? "—"}
                  </div>
                </td>
                <td className="px-4 py-3 text-right align-top">
                  <button
                    onClick={() => onDelete(c.id)}
                    className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700 hover:bg-slate-50"
                  >
                    Delete
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function EditableText({ value, onChange }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const ref = useRef(null);

  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    if (editing && ref.current) ref.current.focus();
  }, [editing]);

  return editing ? (
    <input
      ref={ref}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        setEditing(false);
        onChange(draft.trim());
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
      className="w-full rounded-lg border border-slate-300 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-slate-300"
    />
  ) : (
    <div
      onClick={() => setEditing(true)}
      className="cursor-text rounded-lg px-2 py-1 hover:bg-slate-50"
      title="Click to edit"
    >
      {value}
    </div>
  );
}

// ---------- Study mode ----------

function Study({ cards, statsForUser, setStats, currentUserId }) {
  // "Only Not Sure" toggle
  const [showUnsureOnly, setShowUnsureOnly] = useState(false);

  // session stats
  const [index, setIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [known, setKnown] = useState(0);
  const [unsure, setUnsure] = useState(0);
  const [shuffled, setShuffled] = useState(false);

  // Study pool:
  // - either all cards in this deck
  // - or just cards this user answered "Not sure" before
  const studyPool = useMemo(() => {
    if (!showUnsureOnly) return cards;
    return cards.filter((c) => {
      const st = statsForUser[c.id];
      if (!st) return false;
      return st.unsureCount > 0 || st.lastOutcome === "unsure";
    });
  }, [cards, statsForUser, showUnsureOnly]);

  // order = "indexes into studyPool"
  const [order, setOrder] = useState(() => studyPool.map((_, i) => i));

  // reset when studyPool changes
  useEffect(() => {
    const base = studyPool.map((_, i) => i);
    setOrder(base);
    setIndex(0);
    setFlipped(false);
    setKnown(0);
    setUnsure(0);
  }, [studyPool]);

  // keyboard shortcuts
  useEffect(() => {
    const onKey = (e) => {
      const key = e.key.toLowerCase();
      if (key === "f" || e.key === " ") setFlipped((x) => !x);
      if (e.key === "arrowright" || key === "j") next(1);
      if (e.key === "arrowleft" || key === "k") next(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!cards.length) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-300 p-10 text-center text-slate-500">
        No cards in this deck. Add or import some in Manage mode.
      </div>
    );
  }

  if (showUnsureOnly && studyPool.length === 0) {
    return (
      <div className="space-y-6">
        {/* controls */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm text-slate-500">
            Only Not Sure: 0 cards
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                className="h-4 w-4 cursor-pointer rounded border-slate-400"
                checked={showUnsureOnly}
                onChange={() => setShowUnsureOnly((v) => !v)}
              />
              <span>Only Not Sure</span>
            </label>

            <button
              onClick={() => setShuffled((s) => !s)}
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm hover:bg-slate-50"
            >
              {shuffled ? "Unshuffle" : "Shuffle (weighted)"}
            </button>
            <button
              onClick={() => setFlipped((x) => !x)}
              className="rounded-xl bg-slate-900 px-3 py-2 text-sm text-white shadow hover:opacity-95"
            >
              Flip (F)
            </button>
          </div>
        </div>

        <div className="rounded-2xl border border-dashed border-slate-300 p-10 text-center text-slate-500">
          Great news — for this user, there are no “Not sure” cards yet!
          Turn off “Only Not Sure” to study all cards.
        </div>
      </div>
    );
  }

  if (!order.length) {
    return <div className="p-6 text-slate-500">Preparing cards…</div>;
  }

  const safeIdx = order[index] ?? 0;
  const card = studyPool[safeIdx];

  // Build Merriam-Webster link from the front text.
  const dictionaryUrl = `https://www.merriam-webster.com/dictionary/${encodeURIComponent(
    card.front
  )}`;

  function scoreAndAdvance(outcome) {
    // update persistent stats for this user+card
    setStats((prev) => {
      const next = { ...prev };
      if (!next[currentUserId]) next[currentUserId] = {};
      const cur = next[currentUserId][card.id] || {
        knownCount: 0,
        unsureCount: 0,
        lastOutcome: null,
      };
      if (outcome === "known") {
        next[currentUserId][card.id] = {
          ...cur,
          knownCount: cur.knownCount + 1,
          lastOutcome: "known",
        };
      } else {
        next[currentUserId][card.id] = {
          ...cur,
          unsureCount: cur.unsureCount + 1,
          lastOutcome: "unsure",
        };
      }
      return next;
    });

    // update session stats
    if (outcome === "known") setKnown((n) => n + 1);
    else setUnsure((n) => n + 1);

    // go to next card
    if (shuffled) {
      // choose weighted next from studyPool
      const pick = weightedPickIndex(studyPool, statsForUser, card.id);
      const i = pick ?? ((index + 1) % order.length);
      setIndex(i);
      setFlipped(false);
    } else {
      next(1);
    }
  }

  function next(delta) {
    const max = order.length;
    if (!max) return;
    setIndex((i) => (i + delta + max) % max);
    setFlipped(false);
  }

  function toggleShuffle() {
    if (!studyPool.length) return;
    setShuffled((s) => !s);
    setFlipped(false);
    if (shuffled) {
      // turning shuffle OFF -> go linear
      const base = studyPool.map((_, i) => i);
      setOrder(base);
      setIndex(0);
    }
  }

  return (
    <div className="space-y-6">
      {/* controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm text-slate-500">
          Card {index + 1} / {order.length}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input
              type="checkbox"
              className="h-4 w-4 cursor-pointer rounded border-slate-400"
              checked={showUnsureOnly}
              onChange={() => setShowUnsureOnly((v) => !v)}
            />
            <span>Only Not Sure</span>
          </label>

          <button
            onClick={toggleShuffle}
            className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm hover:bg-slate-50"
          >
            {shuffled ? "Unshuffle" : "Shuffle (weighted)"}
          </button>

          <button
            onClick={() => setFlipped((x) => !x)}
            className="rounded-xl bg-slate-900 px-3 py-2 text-sm text-white shadow hover:opacity-95"
          >
            Flip (F)
          </button>
        </div>
      </div>

      {/* main content */}
      <div className="grid gap-4 md:grid-cols-3">
        <div className="md:col-span-2 space-y-4">
          {/* big card */}
          <div
            className={
              (flipped
                ? "text-2xl leading-snug "
                : "text-5xl font-bold ") +
              "flex h-64 cursor-pointer select-none items-center justify-center rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm"
            }
            onClick={() => setFlipped((x) => !x)}
            title="Click or press F to flip"
          >
            {flipped ? card.back : card.front}
          </div>

          {/* Merriam-Webster link under card */}
          <div className="text-center text-sm text-slate-600">
            <a
              className="text-blue-600 underline hover:text-blue-800"
              href={dictionaryUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="Open Merriam-Webster in a new tab"
            >
              Look up “{card.front}” in Merriam-Webster →
            </a>
          </div>

          <div className="flex items-center justify-between text-sm text-slate-500">
            <div>Press J/→ for next, K/← for previous</div>
            <div>
              Session:{" "}
              <span className="text-green-700">Known {known}</span> ·
              <span className="ml-1 text-amber-700">
                Not sure {unsure}
              </span>
            </div>
          </div>
        </div>

        {/* action buttons */}
        <div className="space-y-2">
          <button
            onClick={() => scoreAndAdvance("known")}
            className="w-full rounded-xl bg-emerald-600 px-4 py-3 font-medium text-white shadow hover:opacity-95"
          >
            I knew it
          </button>
          <button
            onClick={() => scoreAndAdvance("unsure")}
            className="w-full rounded-xl bg-amber-500 px-4 py-3 font-medium text-white shadow hover:opacity-95"
          >
            Not sure
          </button>

          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm text-slate-600">
            <p className="mb-1 font-semibold">Weighted shuffle</p>
            <ul className="list-disc pl-5">
              <li>“Not sure” cards show more often</li>
              <li>Known cards repeat less</li>
              <li>Use “Only Not Sure” to drill weak spots</li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- Footer ----------

function Footer() {
  return (
    <footer className="mt-12 border-t border-slate-200 bg-white">
      <div className="mx-auto max-w-6xl p-4 text-center text-xs text-slate-500">
        Multi-user Flashcards · Deck support · Only Not Sure · Weighted Study · Backup &amp; Restore · Local only
      </div>
    </footer>
  );
}