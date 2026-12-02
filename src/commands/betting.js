const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { supabase } = require('../utils/supabase');
const { getBalance, debit, credit } = require('../utils/wallet');
const { isAdmin } = require('../utils/permissions');
const embeds = require('../utils/embeds');

const MIN_CONTENDERS = 2;
const MAX_CONTENDERS = 20;
const MAX_BUTTON_CONTENDERS = 5;
const MAX_EMBED_TITLE = 256;
const MAX_EMBED_DESCRIPTION = 4096;
const MAX_BUTTON_LABEL = 80;
const MAX_SELECT_OPTION_LABEL = 100;
const MAX_LEGACY_ODDS = 999.99;

const CONTENDER_EMOJIS = [
  '🟦', '🟥', '🟩', '🟨', '🟪', '🟧',
  '7️⃣', '8️⃣', '9️⃣', '🔟',
  '🔵', '🔴', '🟢', '🟡', '🟣', '🟠',
  '🔷', '🔶', '💠', '⭐',
];

const BUTTON_STYLES = [
  ButtonStyle.Primary,
  ButtonStyle.Danger,
  ButtonStyle.Success,
  ButtonStyle.Secondary,
  ButtonStyle.Primary,
];

const NUMERIC_TOKEN_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const POSITIVE_INT_RE = /^\d+$/;
const MATCH_ID_ARG_RE = /^#?(\d+)$/;
const INLINE_ODDS_RE = /^(.+?):\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))$/;

// In-memory registry of Live Match Dashboard messages: matchId -> { channelId, messageId, message }
const dashboardMessages = new Map();

/**
 * Return a distinct color/number badge emoji for contender index (0..19).
 * @param {number} index
 * @returns {string}
 */
function getContenderEmoji(index) {
  return CONTENDER_EMOJIS[index] || `#${index + 1}`;
}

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
 * - Trailing odds: `A vs B vs C 1.1 1.2 1.3`
 * - Inline odds: `A:1.1 vs B:1.2 vs C:1.3` (or mixed with unset odds `A:1.1 vs B`)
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
    '• `mochi creatematch A vs B vs C 1.1 1.2 1.3`\n' +
    '• `mochi creatematch Alpha:1.8 vs Beta:2.5 vs Gamma`';

  if (!Array.isArray(args) || args.length < 2) {
    return { errorTitle: 'Invalid Usage', errorMessage: usageHint };
  }

  const hasVs = args.some((a) => a.toLowerCase() === 'vs');
  let rawEntries = []; // [{ rawName, rawOdds }]

  if (hasVs) {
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
 * Build interactive dashboard components:
 * - 2–5 contenders: one ActionRow of indexed buttons (`bet:<matchId>:<idx>`)
 * - 6–20 contenders: one ActionRow with a StringSelectMenuBuilder (`bet_select:<matchId>`)
 * @param {number|string} matchId
 * @param {Array<{ name: string, odds: number|null }>} participants
 * @param {{ disabled?: boolean }} [options]
 * @returns {ActionRowBuilder[]}
 */
function buildDashboardComponents(matchId, participants, { disabled = false } = {}) {
  if (!participants || participants.length === 0) return [];

  if (participants.length <= MAX_BUTTON_CONTENDERS) {
    const row = new ActionRowBuilder();
    participants.forEach((participant, idx) => {
      const btn = new ButtonBuilder()
        .setCustomId(`bet:${matchId}:${idx}`)
        .setLabel(formatBetButtonLabel(idx, participant))
        .setStyle(BUTTON_STYLES[idx % BUTTON_STYLES.length]);

      if (disabled) {
        btn.setDisabled(true);
      }
      row.addComponents(btn);
    });
    return [row];
  }

  const options = participants.slice(0, 25).map((participant, idx) => {
    const rawLabel = `${idx + 1}. ${participant.name}`;
    const label =
      rawLabel.length > MAX_SELECT_OPTION_LABEL
        ? `${rawLabel.slice(0, MAX_SELECT_OPTION_LABEL - 1)}…`
        : rawLabel;
    const description =
      participant.odds !== null
        ? `Fixed Odds: ${participant.odds.toFixed(2)}x`
        : 'Dynamic pool odds';
    return {
      label,
      value: String(idx),
      description: description.slice(0, 100),
    };
  });

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId(`bet_select:${matchId}`)
    .setPlaceholder(
      disabled
        ? 'Betting is closed for this match'
        : `Select a contender to bet on (${participants.length} contenders)...`
    )
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(options);

  if (disabled) {
    selectMenu.setDisabled(true);
  }

  return [new ActionRowBuilder().addComponents(selectMenu)];
}

/**
 * Build a concise odds summary string for creatematch / dashboard embed field (<= 1024 chars).
 */
function formatOddsSummary(participants) {
  const withOdds = participants.filter((p) => p.odds !== null);
  if (withOdds.length === 0) {
    return 'Dynamic (Based on pool)';
  }

  const parts = participants.map((p, idx) => {
    const emoji = getContenderEmoji(idx);
    return p.odds !== null
      ? `${emoji} **${p.odds.toFixed(2)}x**`
      : `${emoji} Dynamic`;
  });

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
 * Build the Live Match Dashboard Embed dynamically reflecting status, all
 * contenders with distinct color/number emojis, payout odds, and live pool stats.
 */
function buildMatchDashboardEmbed(match, participants, bets = []) {
  const allBets = bets || [];
  const totalPool = allBets.reduce((sum, b) => sum + b.amount, 0);
  const totalBets = allBets.length;
  const isClosed = match.status === 'closed';
  const isCancelled = match.status === 'cancelled';

  let color = 0x00FF00;
  let statusBanner;
  if (isClosed) {
    color = 0x2ECC71;
    statusBanner = `🏁 Match **#${match.id}** has ended!\n🏆 **Winner: ${match.winner}**`;
  } else if (isCancelled) {
    color = 0xF1C40F;
    statusBanner = `⛔ Match **#${match.id}** has been cancelled. All bets have been refunded.`;
  } else {
    const controlHint =
      participants.length <= MAX_BUTTON_CONTENDERS
        ? 'Click a button below'
        : 'Select a contender from the dropdown below';
    statusBanner =
      participants.length === 2
        ? `🏆 A new match is now open for betting!\n${controlHint} or use \`mochi support [match id] <player> <amount>\` to place your bet.`
        : `🏆 A **${participants.length}-contender** match is now open for betting!\n${controlHint} or use \`mochi support [match id] <player> <amount>\` to place your bet.`;
  }

  const contenderLines = participants.map((p, idx) => {
    const emoji = getContenderEmoji(idx);
    const contenderBets = allBets.filter(
      (b) => b.supported.toLowerCase() === p.name.toLowerCase()
    );
    const wagered = contenderBets.reduce((sum, b) => sum + b.amount, 0);
    const pct = totalPool > 0 ? ((wagered / totalPool) * 100).toFixed(1) : '0.0';
    const oddsTag = p.odds !== null ? ` — **${p.odds.toFixed(2)}x**` : '';
    const winnerBadge =
      match.winner && match.winner.toLowerCase() === p.name.toLowerCase() ? ' 🏆' : '';

    return `${emoji} **${idx + 1}. ${p.name}**${winnerBadge}${oddsTag}\n└ Pool: **${wagered.toLocaleString()}** coins (**${pct}%**) • **${contenderBets.length}** bet${contenderBets.length === 1 ? '' : 's'}`;
  });

  const header = `${statusBanner}\n\n`;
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

  return new EmbedBuilder()
    .setColor(color)
    .setTitle(`🎲 Live Match Dashboard (ID: #${match.id})`)
    .setDescription(`${header}${body}`)
    .addFields(
      { name: '📊 Payout Odds', value: formatOddsSummary(participants) },
      {
        name: '💰 Total Pool',
        value: `**${totalPool.toLocaleString()}** coins (**${totalBets}** bet${totalBets === 1 ? '' : 's'})`,
        inline: true,
      }
    )
    .setFooter({ text: 'Mochi Match System' })
    .setTimestamp();
}

/**
 * Register a Live Match Dashboard message so subsequent bets, endmatch, and
 * cancelmatch can update/disable it in place.
 */
function registerDashboardMessage(matchId, msg) {
  if (!matchId || !msg || !msg.id) return;
  dashboardMessages.set(Number(matchId), {
    channelId: msg.channelId || msg.channel?.id || null,
    messageId: msg.id,
    message: msg,
  });
}

async function resolveDashboardMessage(matchId, fallbackMsgOrClient = null) {
  if (fallbackMsgOrClient && typeof fallbackMsgOrClient.edit === 'function') {
    registerDashboardMessage(matchId, fallbackMsgOrClient);
    return fallbackMsgOrClient;
  }

  const entry = dashboardMessages.get(Number(matchId));
  if (!entry) return null;

  if (entry.message && typeof entry.message.edit === 'function') {
    return entry.message;
  }

  const client = fallbackMsgOrClient?.channels ? fallbackMsgOrClient : null;
  if (client && entry.channelId && entry.messageId) {
    try {
      const channel = await client.channels.fetch(entry.channelId);
      if (channel?.messages?.fetch) {
        const fetched = await channel.messages.fetch(entry.messageId);
        if (fetched) {
          entry.message = fetched;
          return fetched;
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Refresh the Live Match Dashboard embed/components in place, disabling
 * interactive controls when the match is closed or cancelled.
 */
async function refreshMatchDashboard(match, fallbackMsgOrClient = null) {
  if (!match) return false;
  const targetMsg = await resolveDashboardMessage(match.id, fallbackMsgOrClient);
  if (!targetMsg) return false;

  try {
    const { data: bets, error: betsError } = await supabase
      .from('match_bets')
      .select('*')
      .eq('match_id', match.id)
      .eq('guild_id', match.guild_id);

    if (betsError) return false;

    const participants = getMatchParticipants(match);
    const isFinished = match.status !== 'open';
    const embed = buildMatchDashboardEmbed(match, participants, bets || []);
    const components = buildDashboardComponents(match.id, participants, {
      disabled: isFinished,
    });

    await targetMsg.edit({ embeds: [embed], components });
    if (isFinished) {
      dashboardMessages.delete(Number(match.id));
    }
    return true;
  } catch (err) {
    console.warn(`⚠️ Could not refresh Live Match Dashboard for Match #${match.id}:`, err.message);
    return false;
  }
}

/**
 * Format a compact contender line for `matches` list entries.
 */
function formatMatchListContenders(participants, maxLength = 260) {
  const full = participants
    .map((p, idx) => `${getContenderEmoji(idx)} **${p.name}**${p.odds !== null ? ` (${p.odds}x)` : ''}`)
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

/**
 * Show the bet-amount modal for a selected contender index on a match.
 */
async function showBetAmountModal(interaction, matchId, participantIdx) {
  if (interaction.message) {
    registerDashboardMessage(matchId, interaction.message);
  }

  const modal = new ModalBuilder()
    .setCustomId(`bet_modal:${matchId}:${participantIdx}`)
    .setTitle('Place Match Bet 🎲');

  const amountInput = new TextInputBuilder()
    .setCustomId('bet_amount')
    .setLabel('How many coins do you want to bet?')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('Enter coin amount (e.g. 500)')
    .setRequired(true);

  modal.addComponents(new ActionRowBuilder().addComponents(amountInput));
  await interaction.showModal(modal);
}

/**
 * Handle modal submission for placing a bet via button or select menu.
 * Supports `bet_modal:<matchId>:<idx>`, `bet_modal_idx_<matchId>_<idx>`, and legacy `bet_modal_[ab]_<matchId>`.
 */
async function handleBetModalSubmit(interaction) {
  const customId = interaction.customId;
  let matchId = NaN;
  let participantIdx = -1;

  const newModalMatch = customId.match(/^bet_modal:(\d+):(\d+)$/);
  if (newModalMatch) {
    matchId = parseInt(newModalMatch[1], 10);
    participantIdx = parseInt(newModalMatch[2], 10);
  } else {
    const idxModalMatch = customId.match(/^bet_modal_idx_(\d+)_(\d+)$/);
    if (idxModalMatch) {
      matchId = parseInt(idxModalMatch[1], 10);
      participantIdx = parseInt(idxModalMatch[2], 10);
    } else {
      const legacyModalMatch = customId.match(/^bet_modal_([ab])_(\d+)$/);
      if (legacyModalMatch) {
        participantIdx = legacyModalMatch[1] === 'a' ? 0 : 1;
        matchId = parseInt(legacyModalMatch[2], 10);
      }
    }
  }

  if (isNaN(matchId) || participantIdx < 0) {
    return false;
  }

  await interaction.deferReply({ ephemeral: true });

  const amountStr = interaction.fields.getTextInputValue('bet_amount').trim();
  const amount = POSITIVE_INT_RE.test(amountStr) ? parseInt(amountStr, 10) : NaN;

  if (isNaN(amount) || amount <= 0) {
    await interaction.followUp({
      content: '❌ Please enter a valid positive whole number for your bet.',
      ephemeral: true,
    });
    return true;
  }

  const guildId = interaction.guild.id;

  const { data: match, error } = await supabase
    .from('matches')
    .select('*')
    .eq('id', matchId)
    .eq('guild_id', guildId)
    .maybeSingle();

  if (error || !match) {
    await interaction.followUp({ content: '❌ Match not found.', ephemeral: true });
    return true;
  }

  if (match.status !== 'open') {
    await refreshMatchDashboard(match, interaction.message || interaction.client);
    await interaction.followUp({
      content: '❌ This match is no longer open for betting.',
      ephemeral: true,
    });
    return true;
  }

  const participants = getMatchParticipants(match);
  const selectedParticipant = participants[participantIdx];
  if (!selectedParticipant) {
    await interaction.followUp({
      content: '❌ Invalid contender selected for this match.',
      ephemeral: true,
    });
    return true;
  }

  const playerName = selectedParticipant.name;

  // Enforce one bet per user per match
  const { data: existingBet } = await supabase
    .from('match_bets')
    .select('id')
    .eq('match_id', match.id)
    .eq('user_id', interaction.user.id)
    .maybeSingle();

  if (existingBet) {
    await interaction.followUp({
      content: '❌ You have already placed a bet on this match. Only one bet is allowed.',
      ephemeral: true,
    });
    return true;
  }

  const balance = await getBalance(interaction.user.id, guildId);
  if (balance < amount) {
    await interaction.followUp({
      content: `❌ Insufficient funds. You only have **${balance.toLocaleString()}** Mochi Coins.`,
      ephemeral: true,
    });
    return true;
  }

  try {
    await debit(
      interaction.user.id,
      guildId,
      amount,
      'match_bet',
      `Bet on ${playerName} in Match #${match.id}`
    );

    const { error: betError } = await supabase.from('match_bets').insert({
      match_id: match.id,
      guild_id: guildId,
      user_id: interaction.user.id,
      supported: playerName,
      amount,
    });

    if (betError) {
      await credit(
        interaction.user.id,
        guildId,
        amount,
        'bet_refund',
        `Refund for failed bet on Match #${match.id}`
      );
      if (betError.code === '23505') {
        await interaction.followUp({
          content: '❌ You have already placed a bet on this match. Only one bet is allowed.',
          ephemeral: true,
        });
        return true;
      }
      throw betError;
    }

    await refreshMatchDashboard(match, interaction.message || interaction.client);

    await interaction.followUp({
      content: `✅ Bet placed successfully! You bet **${amount.toLocaleString()}** coins on **${playerName}** in Match #${match.id}! 🍀`,
      ephemeral: true,
    });

    if (interaction.channel?.send) {
      await interaction.channel.send(
        `🎲 **${interaction.user.username}** placed a bet of **${amount.toLocaleString()}** coins on **${playerName}** (Match #${match.id})!`
      );
    }
  } catch (err) {
    console.error(err);
    await interaction.followUp({
      content: '❌ Something went wrong while placing your bet.',
      ephemeral: true,
    });
  }

  return true;
}

/**
 * Unified interactionCreate handler for Live Match Dashboard buttons,
 * StringSelectMenu selections, and bet-amount modal submissions.
 * Returns true if the interaction belonged to the betting dashboard.
 */
async function handleBetInteraction(interaction) {
  if (interaction.isButton()) {
    const customId = interaction.customId;
    let matchId = NaN;
    let participantIdx = -1;

    const newBtnMatch = customId.match(/^bet:(\d+):(\d+)$/);
    if (newBtnMatch) {
      matchId = parseInt(newBtnMatch[1], 10);
      participantIdx = parseInt(newBtnMatch[2], 10);
    } else {
      const idxBtnMatch = customId.match(/^bet_idx_(\d+)_(\d+)$/);
      if (idxBtnMatch) {
        matchId = parseInt(idxBtnMatch[1], 10);
        participantIdx = parseInt(idxBtnMatch[2], 10);
      } else if (customId.startsWith('bet_a_') || customId.startsWith('bet_b_')) {
        participantIdx = customId.startsWith('bet_a_') ? 0 : 1;
        matchId = parseInt(customId.split('_')[2], 10);
      }
    }

    if (!isNaN(matchId) && participantIdx >= 0) {
      await showBetAmountModal(interaction, matchId, participantIdx);
      return true;
    }
    return false;
  }

  if (interaction.isStringSelectMenu()) {
    const selectMatch = interaction.customId.match(/^bet_select:(\d+)$/);
    if (!selectMatch) return false;

    const matchId = parseInt(selectMatch[1], 10);
    const selectedValue = interaction.values?.[0];
    let participantIdx = POSITIVE_INT_RE.test(String(selectedValue))
      ? parseInt(selectedValue, 10)
      : -1;

    if (participantIdx < 0 && selectedValue && interaction.guild) {
      const { data: match } = await supabase
        .from('matches')
        .select('*')
        .eq('id', matchId)
        .eq('guild_id', interaction.guild.id)
        .maybeSingle();

      if (match) {
        participantIdx = getMatchParticipants(match).findIndex(
          (p) => p.name.toLowerCase() === String(selectedValue).trim().toLowerCase()
        );
      }
    }

    if (participantIdx < 0) {
      await interaction.reply({
        content: '❌ Invalid contender selection.',
        ephemeral: true,
      });
      return true;
    }

    await showBetAmountModal(interaction, matchId, participantIdx);
    return true;
  }

  if (interaction.isModalSubmit()) {
    return handleBetModalSubmit(interaction);
  }

  return false;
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

    const embed = buildMatchDashboardEmbed(match, participants, []);
    const components = buildDashboardComponents(match.id, participants);
    const sentMsg = await message.reply({ embeds: [embed], components });
    registerDashboardMessage(match.id, sentMsg);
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
      const emoji = getContenderEmoji(idx);
      const contenderBets = allBets.filter(
        (b) => b.supported.toLowerCase() === p.name.toLowerCase()
      );
      const totalWagered = contenderBets.reduce((sum, b) => sum + b.amount, 0);
      const pct = totalPool > 0 ? ((totalWagered / totalPool) * 100).toFixed(1) : '0.0';
      const oddsLabel = p.odds !== null ? `**${p.odds}x**` : 'Dynamic';
      const winnerBadge =
        match.winner && match.winner.toLowerCase() === p.name.toLowerCase() ? ' 🏆' : '';

      return (
        `${emoji} **${idx + 1}. ${p.name}**${winnerBadge}\n` +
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

    await debit(
      message.author.id,
      guildId,
      amount,
      'match_bet',
      `Bet on ${supportedPlayer} in Match #${selectedMatch.id}`
    );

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

    await refreshMatchDashboard(selectedMatch, message.client);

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

    await refreshMatchDashboard(closedMatch, message.client);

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

    await refreshMatchDashboard(cancelledMatch, message.client);

    const participants = getMatchParticipants(match);
    const matchTitle = formatMatchTitle(participants, 300);
    const embed = embeds.warning(
      'Match Cancelled ⛔',
      `**${matchTitle}** has been cancelled.\n\n${bets && bets.length > 0 ? `💰 Refunded **${totalRefunded.toLocaleString()}** coins to **${bets.length}** bet(s).` : 'No bets to refund.'}`
    );
    await message.reply({ embeds: [embed] });
  },
};

// Expose helpers and component handlers as non-enumerable properties so
// `...bettingCommands` in index.js does not register them as text commands.
Object.defineProperties(bettingCommands, {
  getMatchParticipants: { value: getMatchParticipants, enumerable: false },
  formatMatchTitle: { value: formatMatchTitle, enumerable: false },
  parseCreateMatchArgs: { value: parseCreateMatchArgs, enumerable: false },
  buildDashboardComponents: { value: buildDashboardComponents, enumerable: false },
  buildMatchDashboardEmbed: { value: buildMatchDashboardEmbed, enumerable: false },
  handleBetInteraction: { value: handleBetInteraction, enumerable: false },
  handleBetModalSubmit: { value: handleBetModalSubmit, enumerable: false },
  refreshMatchDashboard: { value: refreshMatchDashboard, enumerable: false },
});

module.exports = bettingCommands;
