// Career ranks, from Ensign to Admiral. Merit is every ship you've sunk, plus 3 for each
// time your team was the last one left in its sea.

export const RANKS = [
    { title: "Ensign", merit: 0 },
    { title: "Lieutenant", merit: 3 },
    { title: "Lieutenant Commander", merit: 8 },
    { title: "Commander", merit: 15 },
    { title: "Captain", merit: 25 },
    { title: "Commodore", merit: 40 },
    { title: "Rear Admiral", merit: 60 },
    { title: "Admiral", merit: 100 },
];

export function meritOf(profile) {
    return profile.sunk + 3 * profile.victories;
}

// The rank for some merit, the next one up (null at Admiral), and how far along the way
// to it, from 0 to 1.
export function rankFor(merit) {
    const index = RANKS.findLastIndex(rank => merit >= rank.merit);
    const current = RANKS[index];
    const next = RANKS[index + 1] ?? null;
    const progress = next ? (merit - current.merit) / (next.merit - current.merit) : 1;
    return { index, current, next, progress };
}
