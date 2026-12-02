const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');
const { supabase } = require('../utils/supabase');
const { getBalance, debit, credit } = require('../utils/wallet');
const { isAdmin } = require('../utils/permissions');
const embeds = require('../utils/embeds');

const MIN_CONTENDERS = 2;
const MAX_CONTENDERS = 20;
const MAX_EMBED_TITLE = 256;
const MAX_EMBED_DESCRIPTION = 4096;
const MAX_BUTTON_LABEL = 80;
const MAX_LEGACY_ODDS = 999.99;

const NUMERIC_TOKEN_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const POSITIVE_INT_RE = /^\d+$/;
const MATCH_ID_ARG_RE = /^#?(\d+)$/;
const INLINE_ODDS_RE = /^(.+?):\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))$/;

/**
 * Normalize a raw odds value to a positive finite number, or null if unset/invalid.
 * @param {number|string|null|undefined} rawOdds
 * @returns {number|null}
 */
function normalizeOdds(rawOdds) {
  if (rawOdds === null || rawOdds === undefined || rawOdds === '') {
    return null;
  }
  const num = Number(rawOdds);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Return the ordered list of participants [{ name, odds }] for a match row,
 * falling back to legacy player_a/player_b/odds_a/odds_b columns when needed.
 * @param {object|null|undefined} match
 * @returns {Array<{ name: string, odds: number|null }>}
 */
function getMatchParticipants(match) {
  if (!match) return [];

  let rawParticipants = match.participants;
  if (typeof rawParticipants === 'string') {
    try {
      rawParticipants = JSON.parse(rawParticipants);
    } catch {
      rawParticipants = null;
    }
  }

  if (Array.isArray(rawParticipants) && rawParticipants.length > 0) {
    return rawParticipants
      .filter((p) => p && typeof p.name === 'string' && p.name.trim().length > 0)
      .map((p) => ({
        name: p.name.trim(),
        odds: normalizeOdds(p.odds),
      }));
  }

  const legacy = [];
  if (typeof match.player_a === 'string' && match.player_a.trim().length > 0) {
    legacy.push({ name: match.player_a.trim(), odds: normalizeOdds(match.odds_a) });
  }
  if (typeof match.player_b === 'string' && match.player_b.trim().length > 0) {
    legacy.push({ name: match.player_b.trim(), odds: normalizeOdds(match.odds_b) });
  }
  return legacy;
}

/**
 * Format a match title like "A vs B vs C", truncating gracefully so Discord
 * embed titles stay strictly within Discord's 256-character limit.
 * @param {object|Array} matchOrParticipants
 * @param {number} maxLength
 * @returns {string}
 */
function formatMatchTitle(matchOrParticipants, maxLength = 250) {
  const participants = Array.isArray(matchOrParticipants)
    ? matchOrParticipants
    : getMatchParticipants(matchOrParticipants);

  const safeMax = Math.max(1, Math.min(maxLength, MAX_EMBED_TITLE));
  const names = (participants || [])
    .map((p) => (p && typeof p.name === 'string' ? p.name.trim() : ''))
    .filter(Boolean);

  if (names.length === 0) {
    return 'Unknown Match'.slice(0, safeMax);
  }

  const full = names.join(' vs ');
  if (full.length <= safeMax) {
    return full;
  }

  let built = '';
  for (let i = 0; i < names.length; i++) {
    const candidate = i === 0 ? names[i] : `${built} vs ${names[i]}`;
    const remaining = names.length - (i + 1);
    const suffix = remaining > 0 ? ` (+${remaining} more)` : '';

    if (candidate.length + suffix.length <= safeMax) {
      built = candidate;
      continue;
    }

    if (i === 0) {
      const firstSuffix = remaining > 0 ? `… (+${remaining} more)` : '…';
      const sliceLen = Math.max(1, safeMax - firstSuffix.length);
      return `${names[0].slice(0, sliceLen)}${firstSuffix}`.slice(0, safeMax);
    }

    const prevRemaining = names.length - i;
    return `${built} (+${prevRemaining} more)`.slice(0, safeMax);
  }

  return built.slice(0, safeMax);
}

/**
 * Resolve a Discord <@id> mention string into a displayable username if cached.
 */
function cleanMention(str, message) {
  const matchStr = str.match(/^<@!?(\d+)>$/);
  if (matchStr && message) {
    const user =
      message.mentions?.users?.get(matchStr[1]) ||
      message.client?.users?.cache?.get(matchStr[1]);
    return user ? (user.globalName || user.username) : str;
  }
  return str;
}

/**
 * Count consecutive numeric tokens at the end of `tokens`, reserving at least
 * `minReservedHead` leading tokens for contender name(s).
 */
function countTrailingNumericTokens(tokens, minReservedHead = 1) {
  let count = 0;
  for (let i = tokens.length - 1; i >= minReservedHead; i--) {
    if (NUMERIC_TOKEN_RE.test(tokens[i])) {
      count++;
    } else {
      break;
    }
  }
  return count;
}

/**
 * Parse and validate `creatematch` arguments into participants [{ name, odds }].
 * Supports:
 * - `A vs B` / `A vs B vs C ...` (up to 20 contenders)
 * - Trailing odds: `A vs B vs C 1.8 2.5 4.0`
 * - Inline odds: `A:1.8 vs B:2.5 vs C:4.0` (or mixed with unset odds `A:1.8 vs B`)
 * - Legacy 2-contender without `vs`: `A B [OddsA] [OddsB]`
 * @param {string[]} args
 * @param {object} [message]
 * @returns {{ participants?: Array<{name: string, odds: number|null}>, errorTitle?: string, errorMessage?: string }}
 */
function parseCreateMatchArgs(args, message = null) {
  const usageHint =
    'Usage: `mochi creatematch <A> vs <B> [vs C ...] [Odds...]`\n' +
    'Examples:\n' +
    '• `mochi creatematch Alpha vs Beta`\n' +
    '• `mochi creatematch Team A vs Team B vs Team C 1.8 2.5 4.0`\n' +
    '• `mochi creatematch Alpha:1.8 vs Beta:2.5 vs Gamma`';

  if (!Array.isArray(args) || args.length < 2) {
    return { errorTitle: 'Invalid Usage', errorMessage: usageHint };
  }

  const hasVs = args.some((a) => a.toLowerCase() === 'vs');
  let rawEntries = []; // [{ rawName, rawOdds }]

  if (hasVs) {
    // Split args on case-insensitive "vs"
    const segments = [];
    let current = [];
    for (const token of args) {
      if (token.toLowerCase() === 'vs') {
        segments.push(current);
        current = [];
      } else {
        current.push(token);
      }
    }
    segments.push(current);

    if (segments.some((s) => s.length === 0)) {
      return {
        errorTitle: 'Invalid Usage',
        errorMessage: `Contender names cannot be empty.\n\n${usageHint}`,
      };
    }

    const contenderCount = segments.length;
    if (contenderCount < MIN_CONTENDERS) {
      return {
        errorTitle: 'Invalid Match',
        errorMessage: `A match must have at least **${MIN_CONTENDERS}** contenders.`,
      };
    }
    if (contenderCount > MAX_CONTENDERS) {
      return {
        errorTitle: 'Too Many Contenders',
        errorMessage: `A match can have at most **${MAX_CONTENDERS}** contenders (received **${contenderCount}**).`,
      };
    }

    // Check inline odds per segment first (handles `Team A:1.8` and `Team A: 1.8`)
    const inlineParsed = segments.map((segTokens) => {
      const joined = segTokens.join(' ').trim();
      const m = joined.match(INLINE_ODDS_RE);
      if (m) {
        return { rawName: m[1].trim(), rawOdds: m[2], hasInline: true };
      }
      return { rawName: joined, rawOdds: null, hasInline: false };
    });

    const hasAnyInline = inlineParsed.some((item) => item.hasInline);
    const lastSegTokens = segments[segments.length - 1];
    const lastSegmentUsedInline = inlineParsed[inlineParsed.length - 1].hasInline;
    const trailingNumericCount = lastSegmentUsedInline
      ? 0
      : countTrailingNumericTokens(lastSegTokens, 1);

    if (hasAnyInline) {
      if (trailingNumericCount > 0) {
        return {
          errorTitle: 'Invalid Odds Format',
          errorMessage: `Specify odds either inline (\`Name:1.8\`) or as trailing values at the end, not both.\n\n${usageHint}`,
        };
      }
      rawEntries = inlineParsed.map(({ rawName, rawOdds }) => ({ rawName, rawOdds }));
    } else if (trailingNumericCount > 0) {
      if (trailingNumericCount !== contenderCount) {
        return {
          errorTitle: 'Invalid Odds Count',
          errorMessage:
            `Expected **${contenderCount}** odds values (one per contender), but found **${trailingNumericCount}** trailing numeric value(s).\n` +
            `Tip: provide odds for every contender at the end or use inline \`Name:Odds\`.\n\n${usageHint}`,
        };
      }

      const trailingOdds = lastSegTokens.slice(-contenderCount);
      const trimmedLastName = lastSegTokens.slice(0, -contenderCount).join(' ').trim();

      rawEntries = segments.map((segTokens, idx) => ({
        rawName: idx === segments.length - 1 ? trimmedLastName : segTokens.join(' ').trim(),
        rawOdds: trailingOdds[idx],
      }));
    } else {
      rawEntries = inlineParsed.map(({ rawName }) => ({ rawName, rawOdds: null }));
    }
  } else {
    // Legacy 2-contender fallback without "vs": <PlayerA> <PlayerB> [OddsA] [OddsB]
    const trailingNumericCount = countTrailingNumericTokens(args, 2);

    let rawNameA;
    let rawNameB;
    let rawOddsA = null;
    let rawOddsB = null;

    if (trailingNumericCount === 2 && args.length >= 4) {
      rawOddsA = args[args.length - 2];
      rawOddsB = args[args.length - 1];
      rawNameB = args[args.length - 3];
      rawNameA = args.slice(0, -3).join(' ');
    } else if (trailingNumericCount > 0) {
      return {
        errorTitle: 'Invalid Odds Count',
        errorMessage:
          `Expected **2** odds values for a 2-contender match, but found **${trailingNumericCount}**.\n` +
          `Tip: separate contenders with \`vs\`.\n\n${usageHint}`,
      };
    } else {
      rawNameB = args[args.length - 1];
      rawNameA = args.slice(0, -1).join(' ');
    }

    const extractInline = (rawName, existingOdds) => {
      if (existingOdds !== null) return { rawName, rawOdds: existingOdds };
      const m = rawName.trim().match(INLINE_ODDS_RE);
      if (m) return { rawName: m[1].trim(), rawOdds: m[2] };
      return { rawName: rawName.trim(), rawOdds: null };
    };

    rawEntries = [extractInline(rawNameA, rawOddsA), extractInline(rawNameB, rawOddsB)];
  }

  // Validate names, uniqueness, and odds
  const seenNames = new Set();
  const participants = [];

  for (const entry of rawEntries) {
    const cleanedName = cleanMention(entry.rawName, message).trim();
    if (!cleanedName) {
      return {
        errorTitle: 'Invalid Contender',
        errorMessage: `Contender names cannot be empty.\n\n${usageHint}`,
      };
    }

    const lower = cleanedName.toLowerCase();
    if (seenNames.has(lower)) {
      return {
        errorTitle: 'Duplicate Contender',
        errorMessage: `Duplicate contender **${cleanedName}**! Each contender in a match must be unique.`,
      };
    }
    seenNames.add(lower);

    let parsedOdds = null;
    if (entry.rawOdds !== null && entry.rawOdds !== undefined) {
      const num = parseFloat(entry.rawOdds);
      if (!Number.isFinite(num) || num <= 0) {
        return {
          errorTitle: 'Invalid Odds',
          errorMessage: `Invalid odds for **${cleanedName}**: odds must be a positive number greater than \`0\` (e.g. \`1.8\`).`,
        };
      }
      parsedOdds = num;
    }

    participants.push({ name: cleanedName, odds: parsedOdds });
  }

  if (participants.length < MIN_CONTENDERS) {
    return {
      errorTitle: 'Invalid Match',
      errorMessage: `A match must have at least **${MIN_CONTENDERS}** contenders.`,
    };
  }

  return { participants };
}

/**
 * Format a Discord button label safely within the 80-character limit.
 */
function formatBetButtonLabel(index, participant) {
  const prefix = `${index + 1}. `;
  const suffix = participant.odds !== null ? ` (${participant.odds.toFixed(2)}x)` : '';
  const maxNameLen = Math.max(1, MAX_BUTTON_LABEL - prefix.length - suffix.length);
  const name =
    participant.name.length > maxNameLen
      ? `${participant.name.slice(0, Math.max(0, maxNameLen - 1))}…`
      : participant.name;
  return `${prefix}${name}${suffix}`.slice(0, MAX_BUTTON_LABEL);
}

/**
 * Build up to 4 ActionRows (5 buttons each) for 2–20 contenders.
 */
function buildBetButtonRows(matchId, participants) {
  const rows = [];
  const isTwo = participants.length === 2;

  for (let i = 0; i < participants.length; i += 5) {
    const chunk = participants.slice(i, i + 5);
    const row = new ActionRowBuilder();

    chunk.forEach((participant, offset) => {
      const idx = i + offset;
      const style = isTwo
        ? idx === 0
          ? ButtonStyle.Primary
          : ButtonStyle.Danger
        : ButtonStyle.Primary;

      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`bet_idx_${matchId}_${idx}`)
          .setLabel(formatBetButtonLabel(idx, participant))
          .setStyle(style)
      );
    });

    rows.push(row);
  }

  return rows;
}

/**
 * Build a concise odds summary string for creatematch embed field (<= 1024 chars).
 */
function formatOddsSummary(participants) {
  const withOdds = participants.filter((p) => p.odds !== null);
  if (withOdds.length === 0) {
    return 'Dynamic (Based on pool)';
  }

  if (participants.length === 2 && withOdds.length === 2) {
    return `🟦 **${participants[0].odds.toFixed(2)}x**  |  🟥 **${participants[1].odds.toFixed(2)}x**`;
  }

  const parts = participants.map((p, idx) =>
    p.odds !== null
      ? `**${idx + 1}. ${p.name}**: **${p.odds.toFixed(2)}x**`
      : `**${idx + 1}. ${p.name}**: Dynamic`
  );

  let joined = parts.join('  |  ');
  if (joined.length > 1000) {
    joined = '';
    for (let i = 0; i < parts.length; i++) {
      const next = i === 0 ? parts[i] : `${joined}  |  ${parts[i]}`;
      if (next.length > 980) {
        joined += ` … (+${parts.length - i} more)`;
        break;
      }
      joined = next;
    }
  }
  return joined;
}

/**
 * Format a compact contender line for `matches` list entries.
 */
function formatMatchListContenders(participants, maxLength = 260) {
  if (participants.length === 2) {
    const [a, b] = participants;
    const oddsA = a.odds !== null ? ` (${a.odds}x)` : '';
    const oddsB = b.odds !== null ? ` (${b.odds}x)` : '';
    const line = `🟦 **${a.name}**${oddsA} vs 🟥 **${b.name}**${oddsB}`;
    if (line.length <= maxLength) return line;
  }

  const full = participants
    .map((p) => `**${p.name}**${p.odds !== null ? ` (${p.odds}x)` : ''}`)
    .join(' vs ');
  if (full.length <= maxLength) return full;

  return `**${formatMatchTitle(participants, maxLength)}**`;
}

/**
 * Check if an open match includes a contender matching `playerName` (case-insensitive).
 */
function findParticipantInMatch(match, playerName) {
  const target = playerName.trim().toLowerCase();
  return getMatchParticipants(match).find((p) => p.name.toLowerCase() === target) || null;
}

const bettingCommands = {
  // ─── creatematch (admin) ───
  async creatematch(message, args, guildId) {
    if (!isAdmin(message.member)) {
      await message.reply({
        embeds: [embeds.error('Admin Only', 'You need **Administrator** permission to use this command.')],
      });
      return;
    }

    const parsed = parseCreateMatchArgs(args, message);
    if (parsed.errorTitle) {
      await message.reply({
        embeds: [embeds.error(parsed.errorTitle, parsed.errorMessage)],
      });
      return;
    }

    const { participants } = parsed;
    const isTwoContenders = participants.length === 2;
    const legacyOddsA =
      isTwoContenders && participants[0].odds !== null && participants[0].odds <= MAX_LEGACY_ODDS
        ? participants[0].odds
        : null;
    const legacyOddsB =
      isTwoContenders && participants[1].odds !== null && participants[1].odds <= MAX_LEGACY_ODDS
        ? participants[1].odds
        : null;

    const { data: match, error } = await supabase
      .from('matches')
      .insert({
        guild_id: guildId,
        player_a: isTwoContenders ? participants[0].name : null,
        player_b: isTwoContenders ? participants[1].name : null,
        participants,
        status: 'open',
        winner: null,
        odds_a: legacyOddsA,
        odds_b: legacyOddsB,
        created_by: message.author.id,
      })
      .select()
      .single();

    if (error) throw error;

    let matchDisplayBlock;
    if (isTwoContenders) {
      matchDisplayBlock = `### 🟦 ${participants[0].name} \u00A0\u00A0**VS**\u00A0\u00A0 🟥 ${participants[1].name}`;
    } else {
      const lines = participants.map(
        (p, idx) => `**${idx + 1}.** ${p.name}${p.odds !== null ? ` — **${p.odds.toFixed(2)}x**` : ''}`
      );
      matchDisplayBlock = lines.join('\n');
    }

    const headerText = isTwoContenders
      ? `🏆 A new match is now open for betting!\nClick the buttons below or use \`mochi support <player> <amount>\` to place your bet.\n\n`
      : `🏆 A new **${participants.length}-contender** match is now open for betting!\nClick a button below or use \`mochi support <player> <amount>\` to place your bet.\n\n`;

    let description = `${headerText}${matchDisplayBlock}`;
    if (description.length > MAX_EMBED_DESCRIPTION - 16) {
      description = `${description.slice(0, MAX_EMBED_DESCRIPTION - 20)}…`;
    }

    const embed = new EmbedBuilder()
      .setColor(0x00FF00)
      .setTitle(`🎲 Live Match Dashboard (ID: #${match.id})`)
      .setDescription(description)
      .addFields({ name: '📊 Payout Odds', value: formatOddsSummary(participants) })
      .setFooter({ text: 'Mochi Match System' })
      .setTimestamp();

    const components = buildBetButtonRows(match.id, participants);
    await message.reply({ embeds: [embed], components });
  },

  // ─── matches ───
  async matches(message, args, guildId) {
    let page = parseInt(args[0], 10) || 1;
    if (page < 1) page = 1;
    const limit = 10;
    const offset = (page - 1) * limit;

    const { count, error: countError } = await supabase
      .from('matches')
      .select('id', { count: 'exact', head: true })
      .eq('guild_id', guildId)
      .eq('status', 'open');

    if (countError) throw countError;
    const totalPages = Math.ceil((count || 0) / limit) || 1;

    const { data: matches, error } = await supabase
      .from('matches')
      .select('*')
      .eq('guild_id', guildId)
      .eq('status', 'open')
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) throw error;

    if (!matches || matches.length === 0) {
      await message.reply({
        embeds: [embeds.info('No Matches', 'There are no open matches right now on this page.', message.author)],
      });
      return;
    }

    const matchIds = matches.map((m) => m.id);
    const { data: bets, error: betsError } = await supabase
      .from('match_bets')
      .select('match_id, amount')
      .eq('guild_id', guildId)
      .in('match_id', matchIds);

    if (betsError) throw betsError;

    const statsByMatch = new Map();
    for (const bet of bets || []) {
      const current = statsByMatch.get(bet.match_id) || { total: 0, count: 0 };
      current.total += bet.amount;
      current.count += 1;
      statsByMatch.set(bet.match_id, current);
    }

    const entries = [];
    let currentLength = 0;
    const maxDescLen = 3900;

    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const participants = getMatchParticipants(m);
      const stats = statsByMatch.get(m.id) || { total: 0, count: 0 };
      const contendersText = formatMatchListContenders(participants, 260);
      const entry =
        `**#${m.id}** — ${contendersText}\n` +
        `💰 Pool: **${stats.total.toLocaleString()}** coins  |  🎟️ Bets: **${stats.count}**\n` +
        `───────────────────`;

      if (currentLength + entry.length + 1 > maxDescLen && entries.length > 0) {
        entries.push(`*…and ${matches.length - i} more match(es) on this page.*`);
        break;
      }

      entries.push(entry);
      currentLength += entry.length + 1;
    }

    const embed = embeds.betting(
      `Open Matches (Page ${page}/${totalPages})`,
      entries.join('\n')
    );
    await message.reply({ embeds: [embed] });
  },

  // ─── matchinfo ───
  async matchinfo(message, args, guildId) {
    const idMatch = args[0]?.match(MATCH_ID_ARG_RE);
    const matchId = idMatch ? parseInt(idMatch[1], 10) : NaN;
    if (isNaN(matchId)) {
      await message.reply({
        embeds: [embeds.error('Invalid Usage', 'Usage: `mochi matchinfo <match id>`')],
      });
      return;
    }

    const { data: match, error } = await supabase
      .from('matches')
      .select('*')
      .eq('id', matchId)
      .eq('guild_id', guildId)
      .single();

    if (error || !match) {
      await message.reply({ embeds: [embeds.error('Not Found', `Match #${matchId} not found.`)] });
      return;
    }

    const { data: bets, error: betsError } = await supabase
      .from('match_bets')
      .select('*')
      .eq('match_id', matchId)
      .eq('guild_id', guildId);

    if (betsError) throw betsError;

    const participants = getMatchParticipants(match);
    const allBets = bets || [];
    const totalPool = allBets.reduce((sum, b) => sum + b.amount, 0);
    const totalBetsCount = allBets.length;

    const contenderLines = participants.map((p, idx) => {
      const contenderBets = allBets.filter(
        (b) => b.supported.toLowerCase() === p.name.toLowerCase()
      );
      const totalWagered = contenderBets.reduce((sum, b) => sum + b.amount, 0);
      const pct = totalPool > 0 ? ((totalWagered / totalPool) * 100).toFixed(1) : '0.0';
      const oddsLabel = p.odds !== null ? `**${p.odds}x**` : 'Dynamic';
      const winnerBadge =
        match.winner && match.winner.toLowerCase() === p.name.toLowerCase() ? ' 🏆' : '';

      return (
        `**${idx + 1}. ${p.name}**${winnerBadge}\n` +
        `└ Odds: ${oddsLabel} • Bets: **${contenderBets.length}** • Wagered: **${totalWagered.toLocaleString()}** coins (**${pct}%**)`
      );
    });

    const titleText = formatMatchTitle(participants, 220);
    const header =
      `**${titleText}**\n` +
      `Status: **${match.status.toUpperCase()}**` +
      `${match.winner ? `\n🏆 Winner: **${match.winner}**` : ''}\n\n` +
      `**Contenders (${participants.length}):**\n`;

    let body = '';
    for (let i = 0; i < contenderLines.length; i++) {
      const line = contenderLines[i];
      const next = body ? `${body}\n${line}` : line;
      if (header.length + next.length > MAX_EMBED_DESCRIPTION - 60) {
        body += `\n*…and ${contenderLines.length - i} more contender(s).*`;
        break;
      }
      body = next;
    }

    const embedTitle = `📊 Match #${match.id}: ${formatMatchTitle(participants, 230)}`.slice(
      0,
      MAX_EMBED_TITLE
    );

    const embed = new EmbedBuilder()
      .setColor(0x00FF00)
      .setTitle(embedTitle)
      .setDescription(`${header}${body}`)
      .addFields(
        {
          name: '💰 Total Pool',
          value: `**${totalPool.toLocaleString()}** coins`,
          inline: true,
        },
        {
          name: '🎟️ Total Bets',
          value: `**${totalBetsCount}**`,
          inline: true,
        }
      )
      .setFooter({ text: 'Mochi Match System' })
      .setTimestamp();

    await message.reply({ embeds: [embed] });
  },

  // ─── support ───
  async support(message, args, guildId) {
    if (args.length < 2) {
      await message.reply({
        embeds: [
          embeds.error(
            'Invalid Usage',
            'Usage: `mochi support [match id] <PlayerName> <amount>`'
          ),
        ],
      });
      return;
    }

    const amountToken = args[args.length - 1];
    if (!POSITIVE_INT_RE.test(amountToken)) {
      await message.reply({
        embeds: [embeds.error('Invalid Amount', 'Please provide a valid positive whole number.')],
      });
      return;
    }

    const amount = parseInt(amountToken, 10);
    if (isNaN(amount) || amount <= 0) {
      await message.reply({
        embeds: [embeds.error('Invalid Amount', 'Please provide a valid positive number.')],
      });
      return;
    }

    // Fetch open matches in this guild so we can match against JSONB participants and legacy columns
    const { data: openMatches, error: matchesError } = await supabase
      .from('matches')
      .select('*')
      .eq('guild_id', guildId)
      .eq('status', 'open')
      .order('created_at', { ascending: false });

    if (matchesError) throw matchesError;

    if (!openMatches || openMatches.length === 0) {
      await message.reply({
        embeds: [embeds.error('No Active Match', 'There are currently no open matches for betting.')],
      });
      return;
    }

    let selectedMatch = null;
    let selectedParticipant = null;

    const firstIdMatch = args.length >= 3 ? args[0].match(MATCH_ID_ARG_RE) : null;
    const fullPlayerName = cleanMention(args.slice(0, -1).join(' ').trim(), message);

    if (firstIdMatch) {
      const explicitHash = args[0].startsWith('#');
      const candidateMatchId = parseInt(firstIdMatch[1], 10);
      const idMatchedOpen = openMatches.find((m) => m.id === candidateMatchId);
      const candidatePlayerName = cleanMention(args.slice(1, -1).join(' ').trim(), message);

      if (idMatchedOpen) {
        const participantInIdMatch = findParticipantInMatch(idMatchedOpen, candidatePlayerName);
        if (participantInIdMatch || explicitHash) {
          selectedMatch = idMatchedOpen;
          selectedParticipant = participantInIdMatch;
          if (!selectedParticipant) {
            const names = getMatchParticipants(idMatchedOpen)
              .map((p) => `**${p.name}**`)
              .join(', ');
            await message.reply({
              embeds: [
                embeds.error(
                  'Invalid Contender',
                  `**${candidatePlayerName}** is not competing in Match #${idMatchedOpen.id}. Contenders: ${names}.`
                ),
              ],
            });
            return;
          }
        }
      } else if (explicitHash) {
        await message.reply({
          embeds: [embeds.error('Not Found', `Open match #${candidateMatchId} not found.`)],
        });
        return;
      }
    }

    if (!selectedMatch) {
      const matching = [];
      for (const m of openMatches) {
        const p = findParticipantInMatch(m, fullPlayerName);
        if (p) {
          matching.push({ match: m, participant: p });
        }
      }

      if (matching.length === 0) {
        await message.reply({
          embeds: [
            embeds.error(
              'No Active Match',
              `No open match found with contender "${fullPlayerName}".`
            ),
          ],
        });
        return;
      }

      if (matching.length > 1) {
        const matchList = matching
          .slice(0, 10)
          .map(({ match }) => `• **#${match.id}** — ${formatMatchTitle(match, 120)}`)
          .join('\n');
        const extra =
          matching.length > 10 ? `\n*…and ${matching.length - 10} more match(es).*` : '';
        await message.reply({
          embeds: [
            embeds.warning(
              'Multiple Matches Found',
              `**${matching[0].participant.name}** is competing in multiple open matches:\n${matchList}${extra}\n\nPlease specify the match ID:\n\`mochi support <match id> ${matching[0].participant.name} ${amount}\``
            ),
          ],
        });
        return;
      }

      selectedMatch = matching[0].match;
      selectedParticipant = matching[0].participant;
    }

    const supportedPlayer = selectedParticipant.name;

    // Enforce one bet per user per match
    const { data: existingBet } = await supabase
      .from('match_bets')
      .select('id')
      .eq('match_id', selectedMatch.id)
      .eq('user_id', message.author.id)
      .maybeSingle();

    if (existingBet) {
      await message.reply({
        embeds: [
          embeds.error(
            'Already Bet',
            'You have already placed a bet on this match. Only one bet per match is allowed.'
          ),
        ],
      });
      return;
    }

    // Check wallet balance
    const balance = await getBalance(message.author.id, guildId);
    if (balance < amount) {
      await message.reply({
        embeds: [
          embeds.error(
            'Insufficient Funds',
            `You only have **${balance.toLocaleString()}** Mochi Coins. This bet requires **${amount.toLocaleString()}** coins.`
          ),
        ],
      });
      return;
    }

    // Deduct coins from wallet (lock them)
    await debit(
      message.author.id,
      guildId,
      amount,
      'match_bet',
      `Bet on ${supportedPlayer} in Match #${selectedMatch.id}`
    );

    // Record the bet
    const { error: betError } = await supabase.from('match_bets').insert({
      match_id: selectedMatch.id,
      guild_id: guildId,
      user_id: message.author.id,
      supported: supportedPlayer,
      amount,
    });

    if (betError) {
      await credit(
        message.author.id,
        guildId,
        amount,
        'bet_refund',
        `Refund for failed bet on Match #${selectedMatch.id}`
      );
      if (betError.code === '23505') {
        await message.reply({
          embeds: [
            embeds.error(
              'Already Bet',
              'You have already placed a bet on this match. Only one bet per match is allowed.'
            ),
          ],
        });
        return;
      }
      throw betError;
    }

    const embed = embeds.success(
      'Bet Placed! 🎲',
      `You bet **${amount.toLocaleString()}** coins on **${supportedPlayer}** in Match #${selectedMatch.id}!\nGood luck! 🍀`
    );
    await message.reply({ embeds: [embed] });
  },

  // ─── endmatch (admin) ───
  async endmatch(message, args, guildId) {
    if (!isAdmin(message.member)) {
      await message.reply({
        embeds: [embeds.error('Admin Only', 'You need **Administrator** permission to use this command.')],
      });
      return;
    }

    if (args.length < 2) {
      await message.reply({
        embeds: [embeds.error('Invalid Usage', 'Usage: `mochi endmatch <match id> <WinnerName>`')],
      });
      return;
    }

    const idMatch = args[0]?.match(MATCH_ID_ARG_RE);
    const matchId = idMatch ? parseInt(idMatch[1], 10) : NaN;
    const winnerName = cleanMention(args.slice(1).join(' ').trim(), message);

    if (isNaN(matchId)) {
      await message.reply({ embeds: [embeds.error('Invalid ID', 'Match ID must be a number.')] });
      return;
    }

    if (!winnerName) {
      await message.reply({
        embeds: [embeds.error('Invalid Usage', 'Usage: `mochi endmatch <match id> <WinnerName>`')],
      });
      return;
    }

    const { data: match, error } = await supabase
      .from('matches')
      .select('*')
      .eq('id', matchId)
      .eq('guild_id', guildId)
      .eq('status', 'open')
      .single();

    if (error || !match) {
      await message.reply({
        embeds: [embeds.error('Not Found', `Open match #${matchId} not found.`)],
      });
      return;
    }

    const participants = getMatchParticipants(match);
    const winningParticipant = participants.find(
      (p) => p.name.toLowerCase() === winnerName.toLowerCase()
    );

    if (!winningParticipant) {
      const contendersList = participants.map((p) => `**${p.name}**`).join(', ');
      await message.reply({
        embeds: [
          embeds.error(
            'Invalid Winner',
            `**${winnerName}** is not a contender in Match #${matchId}. Contenders: ${contendersList}.`
          ),
        ],
      });
      return;
    }

    const actualWinner = winningParticipant.name;

    // Close the match atomically before distributing payouts to prevent double payout
    const { data: closedMatch, error: updateError } = await supabase
      .from('matches')
      .update({ status: 'closed', winner: actualWinner })
      .eq('id', matchId)
      .eq('guild_id', guildId)
      .eq('status', 'open')
      .select()
      .maybeSingle();

    if (updateError) throw updateError;
    if (!closedMatch) {
      await message.reply({
        embeds: [embeds.error('Already Closed', `Match #${matchId} is no longer open.`)],
      });
      return;
    }

    const { data: bets, error: betsError } = await supabase
      .from('match_bets')
      .select('*')
      .eq('match_id', matchId)
      .eq('guild_id', guildId);

    if (betsError) throw betsError;

    const allBets = bets || [];
    const totalPool = allBets.reduce((sum, b) => sum + b.amount, 0);
    const winningBets = allBets.filter(
      (b) => b.supported.toLowerCase() === actualWinner.toLowerCase()
    );
    const totalWinningAmount = winningBets.reduce((sum, b) => sum + b.amount, 0);

    const winningOdds = normalizeOdds(winningParticipant.odds);
    const hasFixedOdds = winningOdds !== null;

    if (winningBets.length > 0 && (hasFixedOdds || totalWinningAmount > 0)) {
      for (const bet of winningBets) {
        let share;
        let payoutNote;

        if (hasFixedOdds) {
          share = Math.floor(bet.amount * winningOdds);
          payoutNote = `Won bet on Match #${matchId} — ${actualWinner} won! (Odds: ${winningOdds}x, Bet: ${bet.amount}, Return: ${share})`;
        } else {
          share = Math.floor((bet.amount / totalWinningAmount) * totalPool);
          payoutNote = `Won bet on Match #${matchId} — ${actualWinner} won! (Bet: ${bet.amount}, Won: ${share})`;
        }

        if (share > 0) {
          await credit(bet.user_id, guildId, share, 'match_win', payoutNote);
        }
      }
    }

    let outcomeSummary;
    if (totalPool === 0) {
      outcomeSummary = 'No bets were placed on this match.';
    } else if (winningBets.length === 0 || totalWinningAmount === 0) {
      outcomeSummary = 'No winners — 0 coins were wagered on the winning contender.';
    } else if (hasFixedOdds) {
      outcomeSummary = `Winnings distributed based on set odds: **${winningOdds}x**!`;
    } else {
      outcomeSummary = `Winnings distributed proportionally from the **${totalPool.toLocaleString()}** coin pool!`;
    }

    const matchTitle = formatMatchTitle(participants, 300);
    const embed = embeds.success(
      'Match Ended! 🏆',
      `**${matchTitle}**\n🏆 **Winner: ${actualWinner}**\n\n💰 **${totalPool.toLocaleString()}** coins in the pool\n🏅 **${winningBets.length}** winning bet(s)\n${outcomeSummary}`
    );
    await message.reply({ embeds: [embed] });
  },

  // ─── cancelmatch (admin) ───
  async cancelmatch(message, args, guildId) {
    if (!isAdmin(message.member)) {
      await message.reply({
        embeds: [embeds.error('Admin Only', 'You need **Administrator** permission to use this command.')],
      });
      return;
    }

    const idMatch = args[0]?.match(MATCH_ID_ARG_RE);
    const matchId = idMatch ? parseInt(idMatch[1], 10) : NaN;
    if (isNaN(matchId)) {
      await message.reply({
        embeds: [embeds.error('Invalid Usage', 'Usage: `mochi cancelmatch <match id>`')],
      });
      return;
    }

    const { data: match, error } = await supabase
      .from('matches')
      .select('*')
      .eq('id', matchId)
      .eq('guild_id', guildId)
      .eq('status', 'open')
      .single();

    if (error || !match) {
      await message.reply({
        embeds: [embeds.error('Not Found', `Open match #${matchId} not found.`)],
      });
      return;
    }

    // Mark match cancelled atomically to prevent double refunds
    const { data: cancelledMatch, error: updateError } = await supabase
      .from('matches')
      .update({ status: 'cancelled', winner: null })
      .eq('id', matchId)
      .eq('guild_id', guildId)
      .eq('status', 'open')
      .select()
      .maybeSingle();

    if (updateError) throw updateError;
    if (!cancelledMatch) {
      await message.reply({
        embeds: [embeds.error('Already Closed', `Match #${matchId} is no longer open.`)],
      });
      return;
    }

    const { data: bets, error: betsError } = await supabase
      .from('match_bets')
      .select('*')
      .eq('match_id', matchId)
      .eq('guild_id', guildId);

    if (betsError) throw betsError;

    let totalRefunded = 0;
    if (bets && bets.length > 0) {
      for (const bet of bets) {
        await credit(
          bet.user_id,
          guildId,
          bet.amount,
          'match_cancel_refund',
          `Refund for cancelled Match #${matchId}`
        );
        totalRefunded += bet.amount;
      }
    }

    const participants = getMatchParticipants(match);
    const matchTitle = formatMatchTitle(participants, 300);
    const embed = embeds.warning(
      'Match Cancelled ⛔',
      `**${matchTitle}** has been cancelled.\n\n${bets && bets.length > 0 ? `💰 Refunded **${totalRefunded.toLocaleString()}** coins to **${bets.length}** bet(s).` : 'No bets to refund.'}`
    );
    await message.reply({ embeds: [embed] });
  },
};

// Expose helpers as non-enumerable properties so `...bettingCommands` in index.js
// does not register them as Discord chat commands.
Object.defineProperties(bettingCommands, {
  getMatchParticipants: { value: getMatchParticipants, enumerable: false },
  formatMatchTitle: { value: formatMatchTitle, enumerable: false },
  parseCreateMatchArgs: { value: parseCreateMatchArgs, enumerable: false },
});

module.exports = bettingCommands;
