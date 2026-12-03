const fs = require('fs');
const path = require('path');
require('dotenv').config();
const rootEnvPath = path.resolve(__dirname, '../.env.local');
if (fs.existsSync(rootEnvPath)) {
    require('dotenv').config({ path: rootEnvPath });
}
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { 
    default: makeWASocket, 
    DisconnectReason, 
    Browsers, 
    downloadMediaMessage,
    BufferJSON,
    initAuthCreds,
    proto,
    fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const { createClient } = require('@supabase/supabase-js');
const pino = require('pino');
const QRCode = require('qrcode');

const app = express();
app.use(helmet());

// Lista branca estrita para CORS (domínios explícitos da clínica + localhost somente em desenvolvimento)
const extraOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const allowedOrigins = new Set([
    'https://drakatiamooser.vercel.app',
    'https://drakatiamooser-drakatiamooser-2855.vercel.app',
    'https://drakatiamooser-git-main-drakatiamooser-2855.vercel.app',
    'https://katiamooser.com.br',
    'https://www.katiamooser.com.br',
    'https://gerenciadorclinica.vercel.app',
    ...extraOrigins,
    ...(process.env.NODE_ENV !== 'production'
        ? ['http://localhost:3000', 'http://localhost:4100', 'http://127.0.0.1:3000']
        : [])
]);

app.use(cors({
    origin: function (origin, callback) {
        if (!origin || allowedOrigins.has(origin)) {
            return callback(null, true);
        }
        return callback(new Error('Origem bloqueada pela política de CORS restrita'));
    },
    credentials: true
}));

app.use(express.json({ limit: '5mb' }));

// Rate Limiting nativo em memória com limpeza periódica contra crescimento ilimitado
const rateLimitWindowMs = 60 * 1000;
const maxRequestsPerWindow = 60;
const maxTrackedIps = 5000;
const ipRequestCounts = new Map();

setInterval(() => {
    const now = Date.now();
    for (const [ip, record] of ipRequestCounts.entries()) {
        if (now > record.resetTime) {
            ipRequestCounts.delete(ip);
        }
    }
}, rateLimitWindowMs).unref();

function rateLimiter(req, res, next) {
    const forwarded = req.headers['x-forwarded-for'];
    const rawIp = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : req.socket.remoteAddress || 'unknown';
    const ip = rawIp || 'unknown';
    const now = Date.now();
    const clientRecord = ipRequestCounts.get(ip) || { count: 0, resetTime: now + rateLimitWindowMs };

    if (now > clientRecord.resetTime) {
        clientRecord.count = 1;
        clientRecord.resetTime = now + rateLimitWindowMs;
    } else {
        clientRecord.count++;
        if (clientRecord.count > maxRequestsPerWindow) {
            return res.status(429).json({ error: "Muitas requisições. Limite de taxa excedido (Rate Limit)." });
        }
    }

    if (!ipRequestCounts.has(ip) && ipRequestCounts.size >= maxTrackedIps) {
        const oldestKey = ipRequestCounts.keys().next().value;
        if (oldestKey !== undefined) ipRequestCounts.delete(oldestKey);
    }

    ipRequestCounts.set(ip, clientRecord);
    next();
}

app.use('/send-message', rateLimiter);
app.use('/api', rateLimiter);

// Middleware de Autenticação Segura (sem fallback hardcoded)
app.use('/api', (req, res, next) => {
    const authHeader = req.headers.authorization;
    const secret = process.env.WHATSAPP_API_SECRET || process.env.API_SECRET;
    
    if (!secret) {
        console.error("❌ [FATAL]: WHATSAPP_API_SECRET ausente nas variáveis de ambiente!");
        return res.status(500).json({ error: "Configuração do servidor incompleta. WHATSAPP_API_SECRET não definido." });
    }
    
    if (!authHeader || authHeader !== `Bearer ${secret}`) {
        return res.status(401).json({ error: "Acesso Negado. Chave de API inválida." });
    }
    next();
});

let wsClient = null;
try {
    wsClient = require('ws');
} catch (e) {
    console.warn("⚠️ [Aviso]: Módulo 'ws' não encontrado:", e.message);
}

// Configurações do Supabase
const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "https://qjevnawugjtzsvgdndll.supabase.co";
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "";
const TENANT_ID = process.env.TENANT_ID || "00000000-0000-0000-0000-000000000001";

if (!SUPABASE_KEY) {
    console.warn("⚠️ [Aviso]: SUPABASE_SERVICE_ROLE_KEY não configurada. A persistência remota pode falhar.");
}

const supabaseOptions = {
    auth: { persistSession: false }
};
if (wsClient) {
    supabaseOptions.realtime = { transport: wsClient };
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, supabaseOptions);

let sock = null;
let currentQrCode = null;
let connectionStatus = 'disconnected';
let phoneNumber = null;
let supabaseAuthState = null;
let isConnecting = false;
let reconnectTimer = null;

function scheduleReconnect(delayMs = 3000) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectToWhatsApp();
    }, delayMs);
}

const profilePicsMap = new Map();
const groupsMetadataMap = new Map();
const contactsMap = new Map();
const pushNamesMap = new Map();
const lidToPnMap = new Map();

// === 1. USE SUPABASE AUTH STATE (Substitui useMultiFileAuthState) ===
async function useSupabaseAuthState(sb, tenantId) {
    const authCache = new Map();

    // Carrega chaves salvas do Postgres (com paginação para carregar todas as chaves além do limite de 1000)
    try {
        let from = 0;
        const pageSize = 1000;
        let hasMore = true;

        while (hasMore) {
            const { data, error } = await sb
                .from('whatsapp_auth_keys')
                .select('key_id, key_data')
                .eq('tenant_id', tenantId)
                .range(from, from + pageSize - 1);

            if (error) {
                console.error('[Supabase Auth] Erro ao buscar chaves:', error.message);
                break;
            } else if (data && data.length > 0) {
                for (const row of data) {
                    try {
                        const parsed = typeof row.key_data === 'string'
                            ? JSON.parse(row.key_data, BufferJSON.reviver)
                            : JSON.parse(JSON.stringify(row.key_data), BufferJSON.reviver);
                        authCache.set(row.key_id, parsed);
                    } catch {
                        authCache.set(row.key_id, row.key_data);
                    }
                }
                if (data.length < pageSize) {
                    hasMore = false;
                } else {
                    from += pageSize;
                }
            } else {
                hasMore = false;
            }
        }
        console.log(`[Supabase Auth] Carregadas ${authCache.size} chaves de sessão do Postgres.`);
    } catch (err) {
        console.error('[Supabase Auth] Exceção ao carregar auth keys:', err);
    }

    const creds = authCache.get('creds') || initAuthCreds();

    const writeData = async (data, keyId) => {
        authCache.set(keyId, data);
        const serialized = JSON.parse(JSON.stringify(data, BufferJSON.replacer));
        try {
            const { error } = await sb.from('whatsapp_auth_keys').upsert({
                tenant_id: tenantId,
                key_id: keyId,
                key_data: serialized,
                updated_at: new Date().toISOString()
            }, { onConflict: 'tenant_id,key_id' });
            if (error) {
                console.error(`[Supabase Auth] Erro ao gravar key ${keyId}:`, error.message);
            }
        } catch (e) {
            console.error(`[Supabase Auth] Erro ao gravar key ${keyId}:`, e.message);
        }
    };

    const removeData = async (keyId) => {
        authCache.delete(keyId);
        try {
            const { error } = await sb.from('whatsapp_auth_keys').delete().eq('tenant_id', tenantId).eq('key_id', keyId);
            if (error) {
                console.error(`[Supabase Auth] Erro ao remover key ${keyId}:`, error.message);
            }
        } catch (e) {
            console.error(`[Supabase Auth] Erro ao remover key ${keyId}:`, e.message);
        }
    };

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const result = {};
                    for (const id of ids) {
                        const keyId = `${type}-${id}`;
                        let value = authCache.get(keyId);
                        if (!value) {
                            const { data } = await sb
                                .from('whatsapp_auth_keys')
                                .select('key_data')
                                .eq('tenant_id', tenantId)
                                .eq('key_id', keyId)
                                .maybeSingle();
                            if (data?.key_data) {
                                try {
                                    value = JSON.parse(JSON.stringify(data.key_data), BufferJSON.reviver);
                                    authCache.set(keyId, value);
                                } catch {
                                    value = data.key_data;
                                }
                            }
                        }
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        result[id] = value;
                    }
                    return result;
                },
                set: async (data) => {
                    const upsertRows = [];
                    const deleteKeyIds = [];

                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id];
                            const keyId = `${category}-${id}`;
                            if (value) {
                                authCache.set(keyId, value);
                                const serialized = JSON.parse(JSON.stringify(value, BufferJSON.replacer));
                                upsertRows.push({
                                    tenant_id: tenantId,
                                    key_id: keyId,
                                    key_data: serialized,
                                    updated_at: new Date().toISOString()
                                });
                            } else {
                                authCache.delete(keyId);
                                deleteKeyIds.push(keyId);
                            }
                        }
                    }

                    // 1. Grava em lotes de 100 rows no Supabase de forma segura e sequencial
                    // (Evita disparar centenas de fetch concorrentes que travam a conexão HTTP)
                    if (upsertRows.length > 0) {
                        for (let i = 0; i < upsertRows.length; i += 100) {
                            const batch = upsertRows.slice(i, i + 100);
                            try {
                                const { error } = await sb
                                    .from('whatsapp_auth_keys')
                                    .upsert(batch, { onConflict: 'tenant_id,key_id' });
                                if (error) {
                                    console.error('[Supabase Auth] Erro no batch upsert:', error.message);
                                }
                            } catch (e) {
                                console.error('[Supabase Auth] Exceção no batch upsert:', e.message);
                            }
                        }
                    }

                    // 2. Remove chaves excluídas em lote
                    if (deleteKeyIds.length > 0) {
                        try {
                            const { error } = await sb
                                .from('whatsapp_auth_keys')
                                .delete()
                                .eq('tenant_id', tenantId)
                                .in('key_id', deleteKeyIds);
                            if (error) {
                                console.error('[Supabase Auth] Erro no batch delete:', error.message);
                            }
                        } catch (e) {
                            console.error('[Supabase Auth] Exceção no batch delete:', e.message);
                        }
                    }
                }
            }
        },
        saveCreds: async () => {
            return writeData(creds, 'creds');
        },
        clearSession: async () => {
            authCache.clear();
            await sb.from('whatsapp_auth_keys').delete().eq('tenant_id', tenantId);
        }
    };
}

// === 2. CONTROLE MONOTÔNICO DE STATUS & WRITE-BEHIND BATCHER ===
const STATUS_RANK = {
    ERROR: 0,
    PENDING: 1,
    RECEIVED: 1,
    SENT: 2,
    DELIVERED: 3,
    READ: 4,
    PLAYED: 5
};

const MAX_BEST_STATUS_CACHE = 3000;
const bestStatusCache = new Map();

function toEpochSeconds(ts) {
    if (ts === null || ts === undefined) return 0;
    if (typeof ts === 'number') return Number.isFinite(ts) && ts > 0 ? ts : 0;
    if (typeof ts === 'string') {
        const n = Number(ts);
        return Number.isFinite(n) && n > 0 ? n : 0;
    }
    if (typeof ts === 'object') {
        if (typeof ts.toNumber === 'function') {
            const n = ts.toNumber();
            return Number.isFinite(n) && n > 0 ? n : 0;
        }
        const low = Number(ts.low ?? 0);
        const high = Number(ts.high ?? 0);
        const combined = high * 4294967296 + (low >>> 0);
        return Number.isFinite(combined) && combined > 0 ? combined : 0;
    }
    return 0;
}

function normalizeWaStatus(rawStatus) {
    if (rawStatus === null || rawStatus === undefined) return null;
    if (typeof rawStatus === 'number') {
        if (rawStatus === 0) return 'ERROR';
        if (rawStatus === 1) return 'PENDING';
        if (rawStatus === 2) return 'SENT';
        if (rawStatus === 3) return 'DELIVERED';
        if (rawStatus === 4) return 'READ';
        if (rawStatus === 5) return 'PLAYED';
        return null;
    }
    const upper = String(rawStatus).trim().toUpperCase();
    if (upper === 'SERVER_ACK' || upper === 'SENT') return 'SENT';
    if (upper === 'DELIVERY_ACK' || upper === 'DELIVERED') return 'DELIVERED';
    if (upper === 'READ' || upper === 'READ_SELF') return 'READ';
    if (upper === 'PLAYED') return 'PLAYED';
    if (upper === 'PENDING') return 'PENDING';
    if (upper === 'ERROR') return 'ERROR';
    if (upper === 'RECEIVED') return 'RECEIVED';
    return null;
}

function pickHigherStatus(currentStatus, candidateStatus) {
    const cur = normalizeWaStatus(currentStatus);
    const next = normalizeWaStatus(candidateStatus);
    if (!cur) return next || 'SENT';
    if (!next) return cur;
    return (STATUS_RANK[next] ?? 0) > (STATUS_RANK[cur] ?? 0) ? next : cur;
}

function allowedPreviousStatuses(nextStatus) {
    const norm = normalizeWaStatus(nextStatus);
    if (norm === 'SENT') return ['PENDING'];
    if (norm === 'DELIVERED') return ['PENDING', 'SENT'];
    if (norm === 'READ') return ['PENDING', 'SENT', 'DELIVERED'];
    if (norm === 'PLAYED') return ['PENDING', 'SENT', 'DELIVERED', 'READ'];
    return [];
}

function recordBestStatus(msgId, statusStr) {
    if (!msgId || !statusStr) return null;
    const prev = bestStatusCache.get(msgId);
    const best = pickHigherStatus(prev, statusStr);
    if (bestStatusCache.has(msgId)) {
        bestStatusCache.delete(msgId);
    } else if (bestStatusCache.size >= MAX_BEST_STATUS_CACHE) {
        const oldestKey = bestStatusCache.keys().next().value;
        if (oldestKey) bestStatusCache.delete(oldestKey);
    }
    bestStatusCache.set(msgId, best);
    return best;
}

const chatOpQueues = new Map();
function runSerializedForChat(chatJid, task) {
    const key = chatJid || '__global__';
    const prev = chatOpQueues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const cleanup = next.finally(() => {
        if (chatOpQueues.get(key) === cleanup) {
            chatOpQueues.delete(key);
        }
    });
    chatOpQueues.set(key, cleanup);
    return next;
}

async function computeRealUnreadCount(targetJids) {
    if (!supabase || !Array.isArray(targetJids) || targetJids.length === 0) return 0;
    const uniqueJids = Array.from(new Set(targetJids.filter(Boolean)));
    const { data, error } = await supabase
        .from('whatsapp_messages')
        .select('from_me, status, timestamp_ms')
        .eq('tenant_id', TENANT_ID)
        .in('chat_jid', uniqueJids)
        .order('timestamp_ms', { ascending: false })
        .limit(50);

    if (error || !Array.isArray(data)) return 0;

    let count = 0;
    for (const row of data) {
        if (row.from_me === true || row.status === 'READ') break;
        count += 1;
    }
    return count;
}

class BatchFlusher {
    constructor(sb, tenantId, intervalMs = 1500) {
        this.sb = sb;
        this.tenantId = tenantId;
        this.intervalMs = intervalMs;
        this.messagesMap = new Map();
        this.chatsMap = new Map();
        this.lidsMap = new Map();
        this.timer = setInterval(() => this.flush(), this.intervalMs);
        this.isFlushing = false;
    }

    queueMessage(msg) {
        if (!msg || !msg.chat_jid || !msg.message_id) return;
        const key = `${msg.chat_jid}:${msg.message_id}`;
        const prev = this.messagesMap.get(key);
        if (prev) {
            const mergedStatus = msg.from_me
                ? pickHigherStatus(prev.status, pickHigherStatus(bestStatusCache.get(msg.message_id), msg.status))
                : (prev.status === 'READ' ? 'READ' : (msg.status || prev.status));
            this.messagesMap.set(key, {
                ...prev,
                ...msg,
                status: mergedStatus,
                media_url: msg.media_url || prev.media_url || null,
                media_mime: msg.media_mime || prev.media_mime || null,
                media_filename: msg.media_filename || prev.media_filename || null
            });
        } else {
            const cachedStatus = msg.from_me ? pickHigherStatus(msg.status, bestStatusCache.get(msg.message_id)) : msg.status;
            this.messagesMap.set(key, { ...msg, status: cachedStatus });
        }
        if (this.messagesMap.size >= 500) {
            this.flush();
        }
    }

    queueChat(chat) {
        if (!chat || !chat.chat_jid) return;
        const prev = this.chatsMap.get(chat.chat_jid) || {};
        let finalName = chat.name || prev.name || null;
        if (isInvalidName(finalName, chat.phone_number)) {
            finalName = prev.name && !isInvalidName(prev.name, chat.phone_number) ? prev.name : null;
        }
        let finalPushName = chat.push_name || prev.push_name || null;
        let finalPhone = chat.phone_number !== undefined ? chat.phone_number : (prev.phone_number || null);
        // Se o chat for marcado como @lid ou não for @s.whatsapp.net, o phone_number não pode conter hash de LID
        if (finalPhone && (chat.chat_jid.endsWith('@lid') || (!chat.chat_jid.endsWith('@s.whatsapp.net') && !chat.chat_jid.endsWith('@g.us')))) {
            finalPhone = null;
        }
        if (!finalName && finalPushName && !isInvalidName(finalPushName, finalPhone)) {
            finalName = finalPushName;
        }

        // CRÍTICO: Nunca sobrescrever nem retroceder a última mensagem real com dados mais antigos
        const prevTs = prev.last_message_ts ? Number(prev.last_message_ts) : 0;
        const incomingTs = chat.last_message_ts ? Number(chat.last_message_ts) : 0;
        const shouldUseIncomingLast = incomingTs > 0 && incomingTs >= prevTs;
        const finalTs = shouldUseIncomingLast ? incomingTs : (prevTs || chat.last_message_ts || Date.now());

        const mergedChat = {
            ...prev,
            ...chat,
            name: finalName,
            push_name: finalPushName,
            phone_number: finalPhone,
            last_message_ts: finalTs
        };

        if (!shouldUseIncomingLast && prevTs > 0) {
            mergedChat.last_message_id = prev.last_message_id;
            mergedChat.last_message_text = prev.last_message_text;
            mergedChat.last_message_from_me = prev.last_message_from_me;
            mergedChat.last_message_status = prev.last_message_status;
        } else if (shouldUseIncomingLast && incomingTs === prevTs && prev.last_message_id === chat.last_message_id && chat.last_message_from_me) {
            mergedChat.last_message_status = pickHigherStatus(prev.last_message_status, chat.last_message_status);
        }

        if (chat.unread_count === undefined && prev.unread_count !== undefined) {
            mergedChat.unread_count = prev.unread_count;
        }

        this.chatsMap.set(chat.chat_jid, mergedChat);
    }

    queueLidMapping(lid, pn, phone) {
        if (!lid || !pn) return;
        this.lidsMap.set(lid, {
            tenant_id: this.tenantId,
            lid_jid: lid,
            pn_jid: pn,
            phone_number: phone,
            updated_at: new Date().toISOString()
        });
    }

    async flush() {
        if (this.isFlushing) return;
        this.isFlushing = true;

        try {
            // 1. Flush LIDs
            if (this.lidsMap.size > 0) {
                const lidsToFlush = Array.from(this.lidsMap.values()).slice(0, 500);
                for (const item of lidsToFlush) {
                    this.lidsMap.delete(item.lid_jid);
                }
                const { error: lidErr } = await this.sb
                    .from('whatsapp_lid_mappings')
                    .upsert(lidsToFlush, { onConflict: 'tenant_id,lid_jid' });
                if (lidErr) console.error('[BatchFlusher] Erro upsert LIDs:', lidErr.message);
            }

            // 2. Flush Chats
            if (this.chatsMap.size > 0) {
                const chatsToFlush = Array.from(this.chatsMap.values()).slice(0, 500);
                for (const item of chatsToFlush) {
                    this.chatsMap.delete(item.chat_jid);
                }
                const { error: chatErr } = await this.sb
                    .from('whatsapp_chats')
                    .upsert(chatsToFlush, { onConflict: 'tenant_id,chat_jid' });
                if (chatErr) console.error('[BatchFlusher] Erro upsert Chats:', chatErr.message);
            }

            // 3. Flush Messages
            if (this.messagesMap.size > 0) {
                const msgsToFlush = Array.from(this.messagesMap.values()).slice(0, 500);
                for (const item of msgsToFlush) {
                    this.messagesMap.delete(`${item.chat_jid}:${item.message_id}`);
                }
                const { error: msgErr } = await this.sb
                    .from('whatsapp_messages')
                    .upsert(msgsToFlush, { onConflict: 'tenant_id,chat_jid,message_id' });
                if (msgErr) console.error('[BatchFlusher] Erro upsert Messages:', msgErr.message);
            }
        } catch (e) {
            console.error('[BatchFlusher] Exceção durante flush:', e.message);
        } finally {
            this.isFlushing = false;
        }
    }
}

const batchFlusher = new BatchFlusher(supabase, TENANT_ID, 1500);

// === 3. UNIFICAÇÃO DE LIDs E JIDs CANÔNICOS ===
async function loadLidMappingsFromDb() {
    try {
        const { data, error } = await supabase
            .from('whatsapp_lid_mappings')
            .select('lid_jid, pn_jid')
            .eq('tenant_id', TENANT_ID);

        if (!error && data) {
            for (const r of data) {
                lidToPnMap.set(r.lid_jid, r.pn_jid);
            }
            console.log(`[LID Mapping] Carregados ${lidToPnMap.size} mapeamentos de LID do Supabase.`);
        }
    } catch (e) {
        console.error('[LID Mapping] Erro ao carregar do DB:', e.message);
    }
}

function registerLidMapping(lid, pn) {
    if (!lid || !pn) return;
    const cleanLid = lid.replace(/:.*@/, '@');
    const cleanPn = pn.replace(/:.*@/, '@');
    const rawNumber = cleanPn.split('@')[0];
    lidToPnMap.set(cleanLid, cleanPn);
    batchFlusher.queueLidMapping(cleanLid, cleanPn, rawNumber);
}

async function resolveCanonicalJidAsync(keyOrJid, alt = null) {
    if (!keyOrJid) return null;
    let jid = typeof keyOrJid === 'string' ? keyOrJid : keyOrJid.remoteJid;
    let altJid = alt || (typeof keyOrJid === 'object' ? keyOrJid.remoteJidAlt : null);

    if (jid) jid = jid.replace(/:.*@/, '@');
    if (altJid) altJid = altJid.replace(/:.*@/, '@');

    if (jid?.endsWith('@lid') && altJid?.endsWith('@s.whatsapp.net')) {
        registerLidMapping(jid, altJid);
        return altJid;
    }
    if (jid?.endsWith('@s.whatsapp.net') && altJid?.endsWith('@lid')) {
        registerLidMapping(altJid, jid);
        return jid;
    }
    if (jid?.endsWith('@lid')) {
        if (lidToPnMap.has(jid)) {
            return lidToPnMap.get(jid);
        }
        if (sock?.signalRepository?.lidMapping?.getPNForLID) {
            try {
                const pn = await sock.signalRepository.lidMapping.getPNForLID(jid);
                if (pn) {
                    const fullPn = pn.endsWith('@s.whatsapp.net') ? pn : `${pn}@s.whatsapp.net`;
                    registerLidMapping(jid, fullPn);
                    return fullPn;
                }
            } catch (e) {}
        }
        if (supabase) {
            try {
                const { data: mapRow } = await supabase
                    .from('whatsapp_lid_mappings')
                    .select('pn_jid')
                    .eq('tenant_id', TENANT_ID)
                    .eq('lid_jid', jid)
                    .maybeSingle();
                if (mapRow?.pn_jid) {
                    registerLidMapping(jid, mapRow.pn_jid);
                    return mapRow.pn_jid;
                }
                const { data: chatRow } = await supabase
                    .from('whatsapp_chats')
                    .select('chat_jid')
                    .eq('tenant_id', TENANT_ID)
                    .eq('lid_jid', jid)
                    .maybeSingle();
                if (chatRow?.chat_jid && chatRow.chat_jid.endsWith('@s.whatsapp.net')) {
                    registerLidMapping(jid, chatRow.chat_jid);
                    return chatRow.chat_jid;
                }
            } catch {}
        }
    }
    return jid;
}

function resolveCanonicalJid(keyOrJid, alt = null) {
    if (!keyOrJid) return null;
    let jid = typeof keyOrJid === 'string' ? keyOrJid : keyOrJid.remoteJid;
    let altJid = alt || (typeof keyOrJid === 'object' ? keyOrJid.remoteJidAlt : null);

    if (jid) jid = jid.replace(/:.*@/, '@');
    if (altJid) altJid = altJid.replace(/:.*@/, '@');

    if (jid?.endsWith('@lid') && altJid?.endsWith('@s.whatsapp.net')) {
        registerLidMapping(jid, altJid);
        return altJid;
    }
    if (jid?.endsWith('@s.whatsapp.net') && altJid?.endsWith('@lid')) {
        registerLidMapping(altJid, jid);
        return jid;
    }
    if (jid?.endsWith('@lid') && lidToPnMap.has(jid)) {
        return lidToPnMap.get(jid);
    }
    return jid;
}

function getChatType(jid) {
    if (!jid) return 'user';
    if (jid.endsWith('@g.us')) return 'group';
    if (jid.endsWith('@newsletter')) return 'channel';
    return 'user';
}

function isInvalidName(name, phone) {
    if (!name) return true;
    if (/^[\+\d\s\-\(\)∙\*\.\_]+$/.test(name)) return true;
    if (/^Contato \d{4}$/.test(name)) return true;
    if (phone && name === phone) return true;
    return false;
}

// === 4. PROCESSADOR UNIVERSAL DE MENSAGENS E MÍDIAS ===
function extractMessageContent(msg) {
    if (!msg || !msg.message) return null;
    let m = msg.message;
    if (m.ephemeralMessage) m = m.ephemeralMessage.message;
    if (m.viewOnceMessage) m = m.viewOnceMessage.message;
    if (m.viewOnceMessageV2) m = m.viewOnceMessageV2.message;
    if (m.documentWithCaptionMessage) m = m.documentWithCaptionMessage.message;

    if (!m) return null;
    if (m.conversation) return m.conversation;
    if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
    if (m.imageMessage?.caption) return m.imageMessage.caption;
    if (m.imageMessage) return "📷 Foto";
    if (m.videoMessage?.caption) return m.videoMessage.caption;
    if (m.videoMessage) return "🎥 Vídeo";
    if (m.audioMessage) return "🎵 Áudio";
    if (m.documentMessage) return `📄 ${m.documentMessage.fileName || 'Documento'}`;
    if (m.stickerMessage) return "🎨 Figurinha";
    if (m.contactMessage) return `👤 Contato: ${m.contactMessage.displayName || ''}`;
    if (m.contactsArrayMessage) return "👥 Contatos";
    if (m.locationMessage) return "📍 Localização";
    if (m.liveLocationMessage) return "📍 Localização em tempo real";
    if (m.pollCreationMessage) return `📊 Enquete: ${m.pollCreationMessage.name || ''}`;
    if (m.buttonsResponseMessage?.selectedDisplayText) return m.buttonsResponseMessage.selectedDisplayText;
    if (m.listResponseMessage?.title) return m.listResponseMessage.title;
    if (m.templateButtonReplyMessage?.selectedDisplayText) return m.templateButtonReplyMessage.selectedDisplayText;
    
    const type = Object.keys(m)[0];
    if (type && type !== 'messageContextInfo') {
        return `[Mensagem: ${type}]`;
    }
    return "Mensagem Suportada Parcialmente";
}

async function uploadMediaToStorage(msg, tenantId) {
    if (!msg || !msg.message) return null;
    let m = msg.message;
    if (m.ephemeralMessage) m = m.ephemeralMessage.message;
    if (m.viewOnceMessage) m = m.viewOnceMessage.message;
    if (m.viewOnceMessageV2) m = m.viewOnceMessageV2.message;
    if (m.documentWithCaptionMessage) m = m.documentWithCaptionMessage.message;

    let mediaObj = null;
    let ext = 'bin';
    let mime = 'application/octet-stream';

    if (m?.imageMessage) { mediaObj = m.imageMessage; ext = 'jpg'; mime = mediaObj.mimetype || 'image/jpeg'; }
    else if (m?.videoMessage) { mediaObj = m.videoMessage; ext = 'mp4'; mime = mediaObj.mimetype || 'video/mp4'; }
    else if (m?.audioMessage) { mediaObj = m.audioMessage; ext = 'ogg'; mime = mediaObj.mimetype || 'audio/ogg'; }
    else if (m?.documentMessage) { 
        mediaObj = m.documentMessage; 
        ext = mediaObj.fileName ? path.extname(mediaObj.fileName).replace('.', '') || 'pdf' : 'pdf';
        mime = mediaObj.mimetype || 'application/pdf';
    }
    else if (m?.stickerMessage) { mediaObj = m.stickerMessage; ext = 'webp'; mime = mediaObj.mimetype || 'image/webp'; }

    if (!mediaObj) return null;

    try {
        const buffer = await downloadMediaMessage(
            msg,
            'buffer',
            {},
            { logger: pino({ level: 'silent' }) }
        );

        if (!buffer || buffer.length === 0) return null;

        const filePath = `${tenantId}/${msg.key.id}.${ext}`;
        const { error } = await supabase.storage
            .from('whatsapp-media')
            .upload(filePath, buffer, { contentType: mime, upsert: true });

        if (error) {
            console.error('[Storage Upload Error]:', error.message);
            return null;
        }

        const { data: publicUrlData } = supabase.storage
            .from('whatsapp-media')
            .getPublicUrl(filePath);

        return {
            mediaUrl: publicUrlData?.publicUrl || null,
            mime,
            fileName: mediaObj.fileName || `media.${ext}`
        };
    } catch (e) {
        console.error('[Download/Upload Media]:', e.message);
        return null;
    }
}

async function processMessage(msg, { isRealtime = false } = {}) {
    if (!msg || !msg.message) return;
    const rawJid = msg.key?.remoteJid;
    if (!rawJid || rawJid === 'status@broadcast') return;

    if (
        msg.message.protocolMessage || 
        msg.message.senderKeyDistributionMessage ||
        msg.message.reactionMessage ||
        msg.message.keepAliveMessage ||
        msg.message.historySyncNotification
    ) {
        return;
    }

    const canonicalJid = await resolveCanonicalJidAsync(msg.key);
    const text = extractMessageContent(msg);
    if (!text || text.trim() === '') return;

    const fromMe = Boolean(msg.key.fromMe);
    const type = getChatType(canonicalJid);
    const isLid = canonicalJid.endsWith('@lid');
    const phone = isLid ? null : canonicalJid.split('@')[0];

    if (msg.pushName && !fromMe) {
        pushNamesMap.set(canonicalJid, msg.pushName);
        if (rawJid !== canonicalJid) pushNamesMap.set(rawJid, msg.pushName);
    }

    const agendaName = contactsMap.get(canonicalJid) || contactsMap.get(rawJid) || null;
    const pushName = pushNamesMap.get(canonicalJid) || pushNamesMap.get(rawJid) || msg.pushName || null;
    let resolvedName = agendaName || null;
    if (isInvalidName(resolvedName, phone)) {
        resolvedName = type === 'group' ? 'Grupo' : null;
    }

    const timestamp = msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now();
    const msgId = msg.key.id || `${canonicalJid}-${timestamp}`;

    let hasMedia = false;
    let mediaType = null;
    let m = msg.message;
    if (m.ephemeralMessage) m = m.ephemeralMessage.message;
    if (m.viewOnceMessage) m = m.viewOnceMessage.message;
    if (m.viewOnceMessageV2) m = m.viewOnceMessageV2.message;
    if (m.documentWithCaptionMessage) m = m.documentWithCaptionMessage.message;

    if (m?.imageMessage) { hasMedia = true; mediaType = 'image'; }
    else if (m?.videoMessage) { hasMedia = true; mediaType = 'video'; }
    else if (m?.audioMessage) { hasMedia = true; mediaType = 'audio'; }
    else if (m?.documentMessage) { hasMedia = true; mediaType = 'document'; }
    else if (m?.stickerMessage) { hasMedia = true; mediaType = 'sticker'; }

    let messageStatus = 'RECEIVED';
    if (fromMe) {
        const parsedStatus = normalizeWaStatus(msg.status) || 'SENT';
        messageStatus = pickHigherStatus(parsedStatus, bestStatusCache.get(msgId));
    }

    const msgRecord = {
        tenant_id: TENANT_ID,
        chat_jid: canonicalJid,
        message_id: msgId,
        from_me: fromMe,
        sender_jid: msg.key.participant ? resolveCanonicalJid({ remoteJid: msg.key.participant }) : null,
        text_content: text,
        timestamp_ms: timestamp,
        status: messageStatus,
        has_media: hasMedia,
        media_type: mediaType,
        media_url: null,
        media_mime: null,
        media_filename: null,
        quoted_message_id: null,
        raw_key: msg.key,
        raw_message: msg.message,
        created_at: new Date(timestamp).toISOString()
    };

    if (isRealtime && supabase) {
        try {
            await runSerializedForChat(canonicalJid, async () => {
                const { data: existingMsg } = await supabase
                    .from('whatsapp_messages')
                    .select('message_id, status')
                    .eq('tenant_id', TENANT_ID)
                    .eq('chat_jid', canonicalJid)
                    .eq('message_id', msgId)
                    .maybeSingle();

                if (existingMsg) {
                    msgRecord.status = fromMe
                        ? pickHigherStatus(existingMsg.status, messageStatus)
                        : (existingMsg.status === 'READ' ? 'READ' : messageStatus);
                }

                await supabase
                    .from('whatsapp_messages')
                    .upsert(msgRecord, { onConflict: 'tenant_id,chat_jid,message_id' });

                const lidCandidate = isLid ? canonicalJid : (rawJid.endsWith('@lid') ? rawJid : null);
                const { data: existingChat } = await supabase
                    .from('whatsapp_chats')
                    .select('chat_jid, lid_jid, name, push_name, unread_count, last_message_ts, last_message_id, last_message_status')
                    .eq('tenant_id', TENANT_ID)
                    .eq('chat_jid', canonicalJid)
                    .maybeSingle();

                if (fromMe) {
                    // Quando nós respondemos (seja pelo sistema ou pelo aparelho), mensagens recebidas anteriores ficam lidas
                    await supabase
                        .from('whatsapp_messages')
                        .update({ status: 'READ' })
                        .eq('tenant_id', TENANT_ID)
                        .in('chat_jid', [canonicalJid, rawJid, existingChat?.lid_jid].filter(Boolean))
                        .eq('from_me', false)
                        .neq('status', 'READ');
                }

                const prevTs = Number(existingChat?.last_message_ts || 0);
                const isNewest = timestamp >= prevTs;
                const nextUnread = fromMe
                    ? 0
                    : await computeRealUnreadCount([canonicalJid, rawJid, lidCandidate, existingChat?.lid_jid]);

                const nowIso = new Date().toISOString();

                if (existingChat) {
                    const chatPatch = {
                        unread_count: nextUnread,
                        updated_at: nowIso
                    };
                    if (lidCandidate) chatPatch.lid_jid = lidCandidate;
                    if (resolvedName && !isInvalidName(resolvedName, phone)) chatPatch.name = resolvedName;
                    if (pushName && !isInvalidName(pushName, phone)) chatPatch.push_name = pushName;
                    if (isNewest) {
                        chatPatch.last_message_id = msgId;
                        chatPatch.last_message_text = text;
                        chatPatch.last_message_from_me = fromMe;
                        chatPatch.last_message_status = (existingChat.last_message_id === msgId && fromMe)
                            ? pickHigherStatus(existingChat.last_message_status, msgRecord.status)
                            : msgRecord.status;
                        chatPatch.last_message_ts = timestamp;
                    }
                    await supabase
                        .from('whatsapp_chats')
                        .update(chatPatch)
                        .eq('tenant_id', TENANT_ID)
                        .eq('chat_jid', canonicalJid);
                } else {
                    await supabase
                        .from('whatsapp_chats')
                        .upsert({
                            tenant_id: TENANT_ID,
                            chat_jid: canonicalJid,
                            lid_jid: lidCandidate,
                            name: resolvedName,
                            push_name: pushName,
                            phone_number: phone,
                            chat_type: type,
                            last_message_id: msgId,
                            last_message_text: text,
                            last_message_from_me: fromMe,
                            last_message_status: msgRecord.status,
                            last_message_ts: timestamp,
                            unread_count: nextUnread,
                            updated_at: nowIso
                        }, { onConflict: 'tenant_id,chat_jid' });
                }
            });
        } catch (rtErr) {
            console.error('[processMessage Realtime] Erro:', rtErr.message);
            batchFlusher.queueMessage(msgRecord);
        }
    } else {
        batchFlusher.queueMessage(msgRecord);

        // Atualiza conversa no lote sem chutar unread_count em histórico
        batchFlusher.queueChat({
            tenant_id: TENANT_ID,
            chat_jid: canonicalJid,
            lid_jid: isLid ? canonicalJid : (rawJid.endsWith('@lid') ? rawJid : null),
            name: resolvedName,
            push_name: pushName,
            phone_number: phone,
            chat_type: type,
            last_message_id: msgId,
            last_message_text: text,
            last_message_from_me: fromMe,
            last_message_status: messageStatus,
            last_message_ts: timestamp,
            updated_at: new Date().toISOString()
        });
    }

    // Se tiver mídia, dispara o upload em background e atualiza apenas os metadados de mídia
    if (hasMedia) {
        uploadMediaToStorage(msg, TENANT_ID).then(async (storageResult) => {
            if (!storageResult?.mediaUrl) return;
            if (isRealtime && supabase) {
                await supabase
                    .from('whatsapp_messages')
                    .update({
                        media_url: storageResult.mediaUrl,
                        media_mime: storageResult.mime,
                        media_filename: storageResult.fileName
                    })
                    .eq('tenant_id', TENANT_ID)
                    .eq('chat_jid', canonicalJid)
                    .eq('message_id', msgRecord.message_id);
            } else {
                batchFlusher.queueMessage({
                    tenant_id: TENANT_ID,
                    chat_jid: canonicalJid,
                    message_id: msgRecord.message_id,
                    from_me: fromMe,
                    status: msgRecord.status,
                    text_content: text,
                    timestamp_ms: timestamp,
                    has_media: true,
                    media_type: mediaType,
                    media_url: storageResult.mediaUrl,
                    media_mime: storageResult.mime,
                    media_filename: storageResult.fileName
                });
            }
        }).catch(err => {
            console.error('[Async Media Upload Error]:', err.message);
        });
    }
}

// === 5. CONEXÃO BAILEYS V7 COM SUPABASE AUTH ===
async function connectToWhatsApp() {
    if (isConnecting) {
        console.log('[WhatsApp] Conexão já em andamento. Aguardando...');
        return;
    }
    isConnecting = true;

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    try {
        await loadLidMappingsFromDb();
        supabaseAuthState = await useSupabaseAuthState(supabase, TENANT_ID);

        let waVersion = undefined;
        try {
            const v = await fetchLatestBaileysVersion();
            waVersion = v.version;
        } catch (e) {
            console.warn('[Baileys] Não foi possível verificar versão recente:', e.message);
        }

        // Antes de criar novo socket, desativa completamente ouvintes do anterior
        // Isso impede que sock.end() dispare o evento 'close' em cascata!
        if (sock) {
            try {
                sock.ev.removeAllListeners('connection.update');
                sock.ev.removeAllListeners('creds.update');
                sock.ev.removeAllListeners('lid-mapping.update');
                sock.ev.removeAllListeners('contacts.upsert');
                sock.ev.removeAllListeners('contacts.update');
                sock.ev.removeAllListeners('messaging-history.set');
                sock.ev.removeAllListeners('messages.upsert');
                sock.ev.removeAllListeners('messages.update');
                sock.ev.removeAllListeners('message-receipt.update');
                sock.ev.removeAllListeners('chats.update');
                sock.ev.removeAllListeners('chats.upsert');
                sock.end();
            } catch (e) {}
            sock = null;
        }

        sock = makeWASocket({
            ...(waVersion ? { version: waVersion } : {}),
            auth: supabaseAuthState.state,
            logger: pino({ level: 'warn' }),
            browser: Browsers.ubuntu('Chrome'),
            syncFullHistory: true,
            shouldSyncHistoryMessage: () => true,
            markOnlineOnConnect: false,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            getMessage: async (key) => {
                const { data } = await supabase
                    .from('whatsapp_messages')
                    .select('raw_message')
                    .eq('tenant_id', TENANT_ID)
                    .eq('message_id', key.id)
                    .maybeSingle();
                return data?.raw_message || undefined;
            }
        });

        sock.ev.on('creds.update', supabaseAuthState.saveCreds);

        // Escuta novos mapeamentos @lid <-> @s.whatsapp.net descobertos nativamente no Baileys v7
        sock.ev.on('lid-mapping.update', async (mappings) => {
            try {
                if (!mappings) return;
                if (Array.isArray(mappings)) {
                    for (const item of mappings) {
                        if (item.lid && item.pn) registerLidMapping(item.lid, item.pn);
                    }
                } else if (typeof mappings === 'object') {
                    for (const [lid, pn] of Object.entries(mappings)) {
                        registerLidMapping(lid, pn);
                    }
                }
            } catch (e) {
                console.error('[LID mapping update error]:', e.message);
            }
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                console.log('QR CODE GERADO PARA WHATSAPP');
                currentQrCode = await QRCode.toDataURL(qr);
                connectionStatus = 'qrcode';
                supabase.from('whatsapp_sessions').upsert({
                    tenant_id: TENANT_ID,
                    status: 'qrcode',
                    last_qr_code: currentQrCode,
                    updated_at: new Date().toISOString()
                }, { onConflict: 'tenant_id' }).then(() => {});
            }

            if (connection === 'close') {
                if (isShuttingDown) {
                    console.log('[WhatsApp] Conexão encerrada durante desligamento gracioso.');
                    return;
                }
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const isLoggedOut = statusCode === DisconnectReason.loggedOut;

                console.log(`[WhatsApp Disconnect] Código: ${statusCode}, isLoggedOut: ${isLoggedOut}, Erro:`, lastDisconnect?.error?.message);

                if (isLoggedOut) {
                    console.log('WhatsApp desconectado por LOGOUT no aparelho. Limpando credenciais...');
                    connectionStatus = 'disconnected';
                    phoneNumber = null;
                    currentQrCode = null;
                    supabase.from('whatsapp_sessions').upsert({
                        tenant_id: TENANT_ID,
                        status: 'disconnected',
                        last_qr_code: null,
                        connected_phone: null,
                        updated_at: new Date().toISOString()
                    }, { onConflict: 'tenant_id' }).then(() => {});
                    if (supabaseAuthState) {
                        await supabaseAuthState.clearSession();
                    }
                    const localAuthDir = path.join(__dirname, 'auth_info_baileys');
                    if (fs.existsSync(localAuthDir)) {
                        fs.rmSync(localAuthDir, { recursive: true, force: true });
                    }
                    scheduleReconnect(3000);
                } else {
                    // Desconexão temporária:
                    // Se o código for 515 (Stream Errored: restart required pós-scan do QR):
                    // o WhatsApp já aceitou o QR e está reiniciando para autenticar.
                    if (statusCode === 515 || statusCode === DisconnectReason.restartRequired) {
                        console.log('🎉 Leitura do QR Code detectada! Reiniciando socket para autenticar...');
                        currentQrCode = null;
                        connectionStatus = 'connecting';
                        scheduleReconnect(1500);
                    } else {
                        // Se for renovação periódica de QR ou timeout (408):
                        if (currentQrCode) {
                            connectionStatus = 'qrcode';
                        } else {
                            connectionStatus = 'disconnected';
                        }
                        console.log('WhatsApp desconectado temporariamente. Reconectando em 3s mantendo QR Code ativo...');
                        scheduleReconnect(3000);
                    }
                }
            } else if (connection === 'open') {
                console.log('WhatsApp conectado com sucesso via Supabase Auth!');
                connectionStatus = 'connected';
                currentQrCode = null;
                phoneNumber = sock.user.id.split(':')[0];

                // Atualiza status na tabela whatsapp_sessions se ela existir
                supabase.from('whatsapp_sessions').upsert({
                    tenant_id: TENANT_ID,
                    status: 'connected',
                    last_qr_code: null,
                    connected_phone: phoneNumber,
                    updated_at: new Date().toISOString()
                }, { onConflict: 'tenant_id' }).then(() => {});
            }
        });

    // Sincronização de Contatos
    const handleContact = (c) => {
        if (!c || !c.id) return;
        const cleanId = c.id.replace(/:.*@/, '@');
        
        // Mapeamento nativo LID se fornecido no contato
        if (c.lid) {
            registerLidMapping(c.lid, cleanId);
        }

        // Nome da agenda do celular
        if (c.name) {
            contactsMap.set(cleanId, c.name);
            const phone = cleanId.split('@')[0];
            if (phone) contactsMap.set(phone, c.name);
            if (c.lid) contactsMap.set(c.lid.replace(/:.*@/, '@'), c.name);
        }

        // PushName público do WhatsApp
        const pushName = c.notify || c.verifiedName || null;
        if (pushName) {
            pushNamesMap.set(cleanId, pushName);
            const phone = cleanId.split('@')[0];
            if (phone) pushNamesMap.set(phone, pushName);
            if (c.lid) pushNamesMap.set(c.lid.replace(/:.*@/, '@'), pushName);
        }

        // Persistência contínua no Supabase para garantir que nomes e pushNames nunca se percam após reinicialização
        const candidateName = c.name || c.verifiedName || null;
        if ((candidateName || pushName) && supabase) {
            const updateFields = {};
            const phone = cleanId.split('@')[0];
            if (candidateName && !isInvalidName(candidateName, phone)) {
                updateFields.name = candidateName;
            }
            if (pushName && !isInvalidName(pushName, phone)) {
                updateFields.push_name = pushName;
            }
            if (Object.keys(updateFields).length > 0) {
                updateFields.updated_at = new Date().toISOString();
                supabase.from('whatsapp_chats')
                    .update(updateFields)
                    .eq('tenant_id', TENANT_ID)
                    .or(`chat_jid.eq.${cleanId},phone_number.eq.${phone}`)
                    .then(() => {});
            }
        }
    };

    sock.ev.on('contacts.upsert', (contacts) => {
        if (Array.isArray(contacts)) contacts.forEach(handleContact);
    });
    sock.ev.on('contacts.update', (updates) => {
        if (Array.isArray(updates)) updates.forEach(handleContact);
    });

    // Sincronização Inicial Completa (messaging-history.set)
    sock.ev.on('messaging-history.set', async (payload) => {
        const { contacts, messages, chats, lidPnMappings } = payload;
        console.log(`[messaging-history.set] Recebidos: ${contacts?.length || 0} contatos, ${chats?.length || 0} chats, ${messages?.length || 0} msgs, ${lidPnMappings?.length || 0} lidMappings.`);

        // 1. Processar mapeamentos LID <-> PN enviados na sincronização do histórico
        if (lidPnMappings && Array.isArray(lidPnMappings)) {
            for (const item of lidPnMappings) {
                if (item.lid && item.pn) {
                    registerLidMapping(item.lid, item.pn);
                }
            }
        }

        // 2. Processar Contatos e Nomes
        if (contacts && Array.isArray(contacts)) {
            contacts.forEach(handleContact);
        }

        // 3. Processar Mensagens Históricas
        if (messages && Array.isArray(messages)) {
            for (const msg of messages) {
                await processMessage(msg, { isRealtime: false });
            }
        }

        // 4. Processar Lista de Conversas (Chats)
        if (chats && Array.isArray(chats)) {
            for (const c of chats) {
                if (!c.id || c.id === 'status@broadcast') continue;
                const rawJid = c.id.replace(/:.*@/, '@');
                const canJid = await resolveCanonicalJidAsync(rawJid, c.lidJid || c.accountLid || null);
                const type = getChatType(canJid);
                
                const isLid = canJid.endsWith('@lid');
                const phone = isLid ? null : canJid.split('@')[0];
                
                const agendaName = contactsMap.get(canJid) || contactsMap.get(rawJid) || c.name || null;
                const pushName = pushNamesMap.get(canJid) || pushNamesMap.get(rawJid) || null;
                
                let name = agendaName;
                if (isInvalidName(name, phone)) {
                    name = type === 'group' ? (c.name || 'Grupo') : null;
                }
                if (!name && pushName && !isInvalidName(pushName, phone)) {
                    name = pushName;
                }

                const prevQueued = batchFlusher.chatsMap.get(canJid);
                const trueTs = (c.conversationTimestamp ? Number(c.conversationTimestamp) * 1000 : null)
                    || (prevQueued?.last_message_ts ? Number(prevQueued.last_message_ts) : null);

                const chatPayload = {
                    tenant_id: TENANT_ID,
                    chat_jid: canJid,
                    lid_jid: isLid ? canJid : (rawJid.endsWith('@lid') ? rawJid : null),
                    name,
                    push_name: pushName,
                    phone_number: phone,
                    chat_type: type,
                    unread_count: c.unreadCount || 0,
                    updated_at: new Date().toISOString()
                };
                if (trueTs) {
                    chatPayload.last_message_ts = trueTs;
                }
                batchFlusher.queueChat(chatPayload);
            }
        }

        await batchFlusher.flush();
    });

    // Mensagens em Tempo Real (messages.upsert)
    sock.ev.on('messages.upsert', async (m) => {
        try {
            if (!m?.messages || !Array.isArray(m.messages)) return;
            const isRealtime = m.type === 'notify';
            for (const msg of m.messages) {
                await processMessage(msg, { isRealtime });
            }
        } catch (e) {
            console.error('[messages.upsert] Erro:', e.message);
        }
    });

    // Sincronização de contagem de não lidas em tempo real (ex.: conversa lida no aparelho celular)
    const syncChatUnreadUpdates = async (updates) => {
        if (!Array.isArray(updates) || !supabase) return;
        for (const u of updates) {
            try {
                if (!u?.id || u.id === 'status@broadcast' || typeof u.unreadCount !== 'number') continue;
                const rawJid = u.id.replace(/:.*@/, '@');
                const canJid = (await resolveCanonicalJidAsync(rawJid)) || rawJid;
                const incomingUnread = Math.max(0, Number(u.unreadCount));

                await runSerializedForChat(canJid, async () => {
                    const { data: chatRow } = await supabase
                        .from('whatsapp_chats')
                        .select('chat_jid, lid_jid, unread_count, last_message_from_me')
                        .eq('tenant_id', TENANT_ID)
                        .or(`chat_jid.eq.${canJid},lid_jid.eq.${rawJid},chat_jid.eq.${rawJid}`)
                        .maybeSingle();

                    if (!chatRow) return;
                    const jids = [chatRow.chat_jid, chatRow.lid_jid, canJid, rawJid].filter(Boolean);

                    if (incomingUnread === 0) {
                        // O celular/WhatsApp oficial marcou a conversa como lida
                        await supabase
                            .from('whatsapp_messages')
                            .update({ status: 'READ' })
                            .eq('tenant_id', TENANT_ID)
                            .in('chat_jid', jids)
                            .eq('from_me', false)
                            .neq('status', 'READ');

                        const patch = {
                            unread_count: 0,
                            updated_at: new Date().toISOString()
                        };
                        if (chatRow.last_message_from_me === false) {
                            patch.last_message_status = 'READ';
                        }
                        await supabase
                            .from('whatsapp_chats')
                            .update(patch)
                            .eq('tenant_id', TENANT_ID)
                            .eq('chat_jid', chatRow.chat_jid);
                    } else {
                        // Nunca confiar em delta do event-buffer do Baileys: sempre recalcula pela tabela real de mensagens
                        const exactUnread = await computeRealUnreadCount(jids);
                        if (exactUnread !== Number(chatRow.unread_count || 0)) {
                            await supabase
                                .from('whatsapp_chats')
                                .update({
                                    unread_count: exactUnread,
                                    updated_at: new Date().toISOString()
                                })
                                .eq('tenant_id', TENANT_ID)
                                .eq('chat_jid', chatRow.chat_jid);
                        }
                    }
                });
            } catch (e) {
                console.error('[chats.update] Erro ao sincronizar unread_count:', e.message);
            }
        }
    };

    sock.ev.on('chats.update', syncChatUnreadUpdates);
    sock.ev.on('chats.upsert', syncChatUnreadUpdates);

    // Atualização de Status de Mensagens Enviadas (Lida, Entregue) — ordem monotônica estrita
    const updateOutgoingMessageStatus = async (msgId, rawRemoteJid, nextStatus, keyObj = null, attempt = 0) => {
        if (!msgId || !nextStatus) return;
        recordBestStatus(msgId, nextStatus);
        const allowedPrev = allowedPreviousStatuses(nextStatus);
        if (allowedPrev.length === 0) return;

        const canJid = (await resolveCanonicalJidAsync(keyObj || { remoteJid: rawRemoteJid })) || rawRemoteJid;

        if (batchFlusher?.messagesMap) {
            for (const [k, queued] of batchFlusher.messagesMap.entries()) {
                if (queued.message_id === msgId && queued.from_me) {
                    queued.status = pickHigherStatus(queued.status, nextStatus);
                    batchFlusher.messagesMap.set(k, queued);
                }
            }
        }

        if (!supabase) return;

        try {
            const { data: updatedRows, error: upErr } = await supabase
                .from('whatsapp_messages')
                .update({ status: nextStatus })
                .eq('tenant_id', TENANT_ID)
                .eq('message_id', msgId)
                .eq('from_me', true)
                .in('status', allowedPrev)
                .select('chat_jid, timestamp_ms, message_id, status');

            if (upErr) {
                console.error('[updateOutgoingMessageStatus] Erro:', upErr.message);
                return;
            }

            let targetRow = updatedRows?.[0] || null;
            if (!targetRow) {
                const { data: existingRow } = await supabase
                    .from('whatsapp_messages')
                    .select('chat_jid, timestamp_ms, message_id, from_me, status')
                    .eq('tenant_id', TENANT_ID)
                    .eq('message_id', msgId)
                    .maybeSingle();

                if (!existingRow && attempt < 2) {
                    setTimeout(() => {
                        updateOutgoingMessageStatus(msgId, rawRemoteJid, nextStatus, keyObj, attempt + 1);
                    }, 450);
                    return;
                }
                if (!existingRow || !existingRow.from_me) return;
                targetRow = existingRow;
            }

            const effectiveStatus = pickHigherStatus(targetRow.status, nextStatus);
            const resolvedChatJid = targetRow.chat_jid || canJid;

            const { data: chatRow } = await supabase
                .from('whatsapp_chats')
                .select('chat_jid, last_message_id, last_message_from_me, last_message_ts, last_message_status')
                .eq('tenant_id', TENANT_ID)
                .or(`chat_jid.eq.${resolvedChatJid},lid_jid.eq.${canJid},chat_jid.eq.${rawRemoteJid}`)
                .maybeSingle();

            if (
                chatRow &&
                chatRow.last_message_from_me === true &&
                (chatRow.last_message_id === msgId || Number(targetRow.timestamp_ms || 0) >= Number(chatRow.last_message_ts || 0))
            ) {
                const finalChatStatus = pickHigherStatus(chatRow.last_message_status, effectiveStatus);
                if (finalChatStatus !== chatRow.last_message_status) {
                    await supabase
                        .from('whatsapp_chats')
                        .update({
                            last_message_status: finalChatStatus,
                            updated_at: new Date().toISOString()
                        })
                        .eq('tenant_id', TENANT_ID)
                        .eq('chat_jid', chatRow.chat_jid);
                }
            }
        } catch (e) {
            console.error('[updateOutgoingMessageStatus] Exceção:', e.message);
        }
    };

    // Quando outro dispositivo nosso (ex.: iPhone) lê uma mensagem recebida de um cliente
    const handleOwnDeviceReadIncoming = async (msgId, rawRemoteJid, keyObj = null) => {
        if (!msgId || !supabase) return;
        const canJid = (await resolveCanonicalJidAsync(keyObj || { remoteJid: rawRemoteJid })) || rawRemoteJid;
        try {
            await supabase
                .from('whatsapp_messages')
                .update({ status: 'READ' })
                .eq('tenant_id', TENANT_ID)
                .eq('message_id', msgId)
                .eq('from_me', false);

            const { data: chatRow } = await supabase
                .from('whatsapp_chats')
                .select('chat_jid, last_message_id, last_message_from_me, unread_count')
                .eq('tenant_id', TENANT_ID)
                .or(`chat_jid.eq.${canJid},lid_jid.eq.${canJid},chat_jid.eq.${rawRemoteJid}`)
                .maybeSingle();

            if (chatRow) {
                const patch = { updated_at: new Date().toISOString() };
                if (chatRow.unread_count > 0 && chatRow.last_message_id === msgId) {
                    patch.unread_count = 0;
                }
                if (chatRow.last_message_from_me === false && chatRow.last_message_id === msgId) {
                    patch.last_message_status = 'READ';
                }
                if (Object.keys(patch).length > 1) {
                    await supabase
                        .from('whatsapp_chats')
                        .update(patch)
                        .eq('tenant_id', TENANT_ID)
                        .eq('chat_jid', chatRow.chat_jid);
                }
            }
        } catch (e) {
            console.error('[handleOwnDeviceReadIncoming] Erro:', e.message);
        }
    };

    sock.ev.on('messages.update', (updates) => {
        if (!Array.isArray(updates)) return;
        for (const { key, update } of updates) {
            if (!key?.id || update?.status === undefined) continue;
            const nextStatus = normalizeWaStatus(update.status);
            if (!nextStatus) continue;
            if (key.fromMe === true) {
                updateOutgoingMessageStatus(key.id, key.remoteJid, nextStatus, key);
            } else if (nextStatus === 'READ' || nextStatus === 'PLAYED') {
                handleOwnDeviceReadIncoming(key.id, key.remoteJid, key);
            }
        }
    });

    sock.ev.on('message-receipt.update', (receiptUpdates) => {
        if (!Array.isArray(receiptUpdates)) return;
        for (const { key, receipt } of receiptUpdates) {
            if (!key?.id || !receipt) continue;
            const isPlayed = toEpochSeconds(receipt.playedTimestamp) > 0;
            const isRead = toEpochSeconds(receipt.readTimestamp) > 0;
            const isDelivered = toEpochSeconds(receipt.receiptTimestamp) > 0;
            if (!isPlayed && !isRead && !isDelivered) continue;

            const nextStatus = isPlayed ? 'PLAYED' : (isRead ? 'READ' : 'DELIVERED');
            if (key.fromMe === true) {
                updateOutgoingMessageStatus(key.id, key.remoteJid, nextStatus, key);
            } else if (isRead || isPlayed) {
                handleOwnDeviceReadIncoming(key.id, key.remoteJid, key);
            }
        }
    });
    } finally {
        isConnecting = false;
    }
}

// Inicializa conexão
connectToWhatsApp();

// === 6. ROTAS HTTP REST ===

app.get('/api/whatsapp/status', (req, res) => {
    res.json({
        status: connectionStatus,
        qr: currentQrCode,
        number: phoneNumber,
        diagnostics: {
            hasServiceRoleKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
            hasAnonKey: Boolean(process.env.SUPABASE_ANON_KEY),
            hasSupabaseUrl: Boolean(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL),
            supabaseKeyLength: SUPABASE_KEY ? SUPABASE_KEY.length : 0,
            tenantId: TENANT_ID,
            authCacheSize: supabaseAuthState ? 'active' : 'inactive'
        }
    });
});

// Endpoint de lista de chats (compatibilidade e fallback)
app.get('/api/whatsapp/chats', async (req, res) => {
    try {
        if (supabase && SUPABASE_KEY) {
            const { data, error } = await supabase
                .from('whatsapp_chats')
                .select('*')
                .eq('tenant_id', TENANT_ID)
                .order('last_message_ts', { ascending: false })
                .limit(50);
            if (!error && data && data.length > 0) {
                const list = data.map(c => ({
                    id: c.chat_jid,
                    lidJid: c.lid_jid || null,
                    name: c.name || c.push_name || null,
                    pushName: c.push_name || null,
                    phoneNumber: c.phone_number || (c.chat_jid.endsWith('@s.whatsapp.net') ? c.chat_jid.split('@')[0] : null),
                    type: c.chat_type,
                    lastMessage: c.last_message_text || 'Conversa sincronizada',
                    lastMessageId: c.last_message_id || null,
                    lastMessageFromMe: Boolean(c.last_message_from_me),
                    lastMessageStatus: c.last_message_status || null,
                    timestamp: Number(c.last_message_ts),
                    unreadCount: c.unread_count || 0
                }));
                return res.json(list);
            }
        }
    } catch (e) {}

    // Fallback de memória ativa do processo Baileys
    if (batchFlusher?.chatsMap?.size > 0) {
        const memoryChats = Array.from(batchFlusher.chatsMap.values())
            .filter(c => c.chat_jid && c.chat_jid !== 'status@broadcast')
            .sort((a, b) => (Number(b.last_message_ts) || 0) - (Number(a.last_message_ts) || 0))
            .slice(0, 100)
            .map(c => ({
                id: c.chat_jid,
                name: c.name || c.push_name || null,
                pushName: c.push_name || null,
                phoneNumber: c.phone_number || (c.chat_jid.endsWith('@s.whatsapp.net') ? c.chat_jid.split('@')[0] : null),
                type: c.chat_type || 'user',
                lastMessage: c.last_message_text || 'Conversa sincronizada',
                timestamp: Number(c.last_message_ts) || Date.now(),
                unreadCount: c.unread_count || 0
            }));
        if (memoryChats.length > 0) return res.json(memoryChats);
    }

    // Fallback do arquivo local chats_store.json
    try {
        const storePath = path.join(__dirname, 'chats_store.json');
        if (fs.existsSync(storePath)) {
            const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
            if (raw.chats && raw.chats.length > 0) {
                return res.json(raw.chats);
            }
        }
    } catch (e) {}

    res.json([]);
});

const VALID_JID_RE = /^[a-zA-Z0-9._:-]{2,100}@[a-zA-Z0-9.-]{2,40}$/;

function sanitizeJid(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return VALID_JID_RE.test(trimmed) ? trimmed : null;
}

function isSafePublicHttpsUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return false;
    try {
        const parsed = new URL(rawUrl.trim());
        if (parsed.protocol !== 'https:') return false;
        const host = parsed.hostname.toLowerCase();
        if (
            !host ||
            host === 'localhost' ||
            host.endsWith('.localhost') ||
            host.endsWith('.local') ||
            host.endsWith('.internal') ||
            host === '0.0.0.0' ||
            host === '::1' ||
            host.startsWith('127.') ||
            host.startsWith('10.') ||
            host.startsWith('169.254.') ||
            host.startsWith('192.168.') ||
            /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
            /^(fc|fd|fe80):/i.test(host)
        ) {
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

function extractWhatsappMediaObjectPath(rawUrl) {
    if (typeof rawUrl !== 'string') return null;
    const m = rawUrl.trim().match(/^https?:\/\/[^/]+\.supabase\.co\/storage\/v1\/object\/(?:public|authenticated|sign)\/whatsapp-media\/(.+?)(?:\?.*)?$/i);
    if (!m || !m[1]) return null;
    try {
        return decodeURIComponent(m[1]).replace(/^\/+/, '');
    } catch {
        return m[1].replace(/^\/+/, '');
    }
}

// Busca sob demanda no aparelho celular (fetchMessageHistory)
app.post('/api/whatsapp/fetch-older-history', async (req, res) => {
    try {
        const chatJid = sanitizeJid(req.body?.chatJid);
        if (!chatJid) {
            return res.status(400).json({ error: 'chatJid válido é obrigatório.' });
        }

        if (!sock || connectionStatus !== 'connected') {
            return res.status(503).json({ error: 'WhatsApp não está conectado.' });
        }

        // Busca a mensagem mais antiga que temos no Supabase para esse chat
        const { data: oldestMsg, error } = await supabase
            .from('whatsapp_messages')
            .select('message_id, timestamp_ms, from_me, raw_key')
            .eq('tenant_id', TENANT_ID)
            .eq('chat_jid', chatJid)
            .order('timestamp_ms', { ascending: true })
            .limit(1)
            .maybeSingle();

        if (error || !oldestMsg) {
            return res.status(404).json({ error: 'Sem mensagem âncora para puxar histórico retroativo.' });
        }

        const msgKey = oldestMsg.raw_key || {
            remoteJid: chatJid,
            fromMe: oldestMsg.from_me,
            id: oldestMsg.message_id
        };

        if (typeof sock.fetchMessageHistory === 'function') {
            const requestId = await sock.fetchMessageHistory(50, msgKey, oldestMsg.timestamp_ms);
            return res.json({ 
                success: true, 
                status: 'requested', 
                requestId, 
                oldestTimestampMs: oldestMsg.timestamp_ms 
            });
        } else {
            return res.status(501).json({ error: 'fetchMessageHistory não disponível no socket' });
        }
    } catch (e) {
        console.error('Erro em fetch-older-history:', e);
        res.status(500).json({ error: e.message });
    }
});

async function markChatReadInDbAndWa(chatJid) {
    const canonicalJid = (await resolveCanonicalJidAsync(chatJid)) || chatJid;
    return runSerializedForChat(canonicalJid, async () => {
        let knownLid = chatJid.endsWith('@lid') ? chatJid : null;
        if (supabase && !knownLid) {
            const { data: chatMeta } = await supabase
                .from('whatsapp_chats')
                .select('lid_jid')
                .eq('tenant_id', TENANT_ID)
                .eq('chat_jid', canonicalJid)
                .maybeSingle();
            if (chatMeta?.lid_jid) knownLid = chatMeta.lid_jid;
        }

        const uniqueJids = Array.from(new Set([canonicalJid, chatJid, knownLid].filter(Boolean)));
        const chatFilter = uniqueJids.map((j) => `chat_jid.eq.${j}`).join(',');

        if (supabase) {
            await supabase
                .from('whatsapp_chats')
                .update({
                    unread_count: 0,
                    updated_at: new Date().toISOString()
                })
                .eq('tenant_id', TENANT_ID)
                .or(chatFilter);

            await supabase
                .from('whatsapp_chats')
                .update({
                    last_message_status: 'READ',
                    updated_at: new Date().toISOString()
                })
                .eq('tenant_id', TENANT_ID)
                .eq('last_message_from_me', false)
                .or(chatFilter);
        }

        if (batchFlusher?.chatsMap) {
            for (const keyJid of uniqueJids) {
                if (batchFlusher.chatsMap.has(keyJid)) {
                    const c = batchFlusher.chatsMap.get(keyJid);
                    c.unread_count = 0;
                    if (c.last_message_from_me === false) {
                        c.last_message_status = 'READ';
                    }
                    batchFlusher.chatsMap.set(keyJid, c);
                }
            }
        }

        let receiptsSent = 0;
        let readReceiptsPrivacy = 'unknown';

        if (sock && connectionStatus === 'connected') {
            try {
                if (typeof sock.fetchPrivacySettings === 'function') {
                    const priv = await sock.fetchPrivacySettings();
                    if (priv?.readreceipts) readReceiptsPrivacy = priv.readreceipts;
                }
            } catch {}

            const { data: unreadMsgs } = supabase ? await supabase
                .from('whatsapp_messages')
                .select('message_id, from_me, raw_key, timestamp_ms, status')
                .eq('tenant_id', TENANT_ID)
                .in('chat_jid', uniqueJids)
                .eq('from_me', false)
                .neq('status', 'READ')
                .order('timestamp_ms', { ascending: false })
                .limit(30) : { data: [] };

            if (unreadMsgs && unreadMsgs.length > 0) {
                const keysToRead = unreadMsgs.map(m => {
                    const rk = m.raw_key || {};
                    const keyObj = {
                        remoteJid: rk.remoteJid || canonicalJid,
                        fromMe: false,
                        id: rk.id || m.message_id
                    };
                    if (rk.participant && String(rk.participant).trim() !== '') {
                        keyObj.participant = rk.participant;
                    }
                    return keyObj;
                });

                let readDeliveredOk = false;
                if (typeof sock.readMessages === 'function') {
                    try {
                        await sock.readMessages(keysToRead);
                        readDeliveredOk = true;
                        receiptsSent = keysToRead.length;
                        console.log(`[mark-read] Enviados ${receiptsSent} recibo(s) (${readReceiptsPrivacy}) para ${canonicalJid}`);
                    } catch (readErr) {
                        console.error('[mark-read] Erro ao chamar sock.readMessages:', readErr.message);
                    }
                }

                if (typeof sock.chatModify === 'function') {
                    const lastMsgs = unreadMsgs.map(m => ({
                        key: m.raw_key || { remoteJid: canonicalJid, fromMe: false, id: m.message_id },
                        messageTimestamp: Math.floor(Number(m.timestamp_ms || Date.now()) / 1000)
                    }));
                    try {
                        await sock.chatModify({ markRead: true, lastMessages: lastMsgs }, unreadMsgs[0]?.raw_key?.remoteJid || canonicalJid);
                    } catch {
                        try {
                            await sock.chatModify({ markRead: true, lastMessages: lastMsgs }, canonicalJid);
                        } catch (cmErr) {
                            console.error('[mark-read] Erro em sock.chatModify:', cmErr.message);
                        }
                    }
                }

                if (readDeliveredOk && supabase) {
                    const msgIds = unreadMsgs.map(m => m.message_id);
                    await supabase
                        .from('whatsapp_messages')
                        .update({ status: 'READ' })
                        .eq('tenant_id', TENANT_ID)
                        .eq('from_me', false)
                        .in('message_id', msgIds);
                }
            }
        }

        return {
            success: true,
            chatJid: canonicalJid,
            unreadCount: 0,
            receiptsSent,
            readReceiptsPrivacy
        };
    });
}

// Marcar Conversa e Mensagens como Lidas (Comunicação com o WhatsApp Oficial)
app.post('/api/whatsapp/mark-read', async (req, res) => {
    try {
        const chatJid = sanitizeJid(req.body?.chatJid);
        if (!chatJid) {
            return res.status(400).json({ error: 'chatJid válido é obrigatório.' });
        }

        const result = await markChatReadInDbAndWa(chatJid);
        return res.json(result);
    } catch (e) {
        console.error('Erro em mark-read:', e);
        res.status(500).json({ error: e.message });
    }
});

// Envio de Mensagens
app.post('/api/whatsapp/send-message', async (req, res) => {
    try {
        const { to, message, documentUrl, documentName } = req.body || {};
        if (typeof to !== 'string' || !to.trim() || (!message && !documentUrl)) {
            return res.status(400).json({ error: 'Destinatário e mensagem/documento são obrigatórios.' });
        }

        if (documentUrl && !isSafePublicHttpsUrl(documentUrl)) {
            return res.status(400).json({ error: 'URL de documento inválida ou não permitida (apenas HTTPS público).' });
        }

        if (!sock || connectionStatus !== 'connected') {
            return res.status(503).json({ error: 'WhatsApp não está conectado.' });
        }

        const trimmedTo = to.trim();
        let cleanNumber = trimmedTo.replace(/\D/g, '');
        let jid = trimmedTo;
        if (!trimmedTo.includes('@')) {
            if (!cleanNumber.startsWith('55') && cleanNumber.length <= 11) {
                cleanNumber = '55' + cleanNumber;
            }
            jid = cleanNumber + '@s.whatsapp.net';
        }
        if (!sanitizeJid(jid)) {
            return res.status(400).json({ error: 'Destinatário WhatsApp inválido.' });
        }

        let sentMsg;
        if (documentUrl) {
            sentMsg = await sock.sendMessage(jid, {
                document: { url: documentUrl },
                mimetype: 'application/pdf',
                fileName: documentName || 'Documento-Clinica.pdf',
                caption: message || ''
            });
        } else {
            sentMsg = await sock.sendMessage(jid, { text: message });
        }

        const timestamp = Date.now();
        const canJid = (await resolveCanonicalJidAsync(sentMsg.key)) || (await resolveCanonicalJidAsync(jid)) || jid;
        const msgId = sentMsg.key.id;
        const initialStatus = pickHigherStatus('SENT', bestStatusCache.get(msgId));
        recordBestStatus(msgId, initialStatus);

        const textContent = message || (documentName ? `📄 ${documentName}` : '[Documento]');
        const msgRecord = {
            tenant_id: TENANT_ID,
            chat_jid: canJid,
            message_id: msgId,
            from_me: true,
            text_content: textContent,
            timestamp_ms: timestamp,
            status: initialStatus,
            has_media: Boolean(documentUrl),
            media_type: documentUrl ? 'document' : null,
            media_url: documentUrl || null,
            raw_key: sentMsg.key,
            raw_message: sentMsg.message,
            created_at: new Date(timestamp).toISOString()
        };

        // Persistência IMEDIATA para evitar race condition com ACKs DELIVERY_ACK que chegam em < 200ms
        // Serializada por chat para evitar corrida de unread_count com processMessage/chats.update
        if (supabase) {
            await runSerializedForChat(canJid, async () => {
                try {
                    await supabase
                        .from('whatsapp_messages')
                        .upsert(msgRecord, { onConflict: 'tenant_id,chat_jid,message_id' });

                    const { data: existingChat } = await supabase
                        .from('whatsapp_chats')
                        .select('chat_jid')
                        .eq('tenant_id', TENANT_ID)
                        .eq('chat_jid', canJid)
                        .maybeSingle();

                    const chatMeta = {
                        last_message_id: msgId,
                        last_message_text: textContent,
                        last_message_from_me: true,
                        last_message_status: initialStatus,
                        last_message_ts: timestamp,
                        unread_count: 0,
                        updated_at: new Date().toISOString()
                    };

                    if (existingChat) {
                        await supabase
                            .from('whatsapp_chats')
                            .update(chatMeta)
                            .eq('tenant_id', TENANT_ID)
                            .eq('chat_jid', canJid);
                    } else {
                        const isLid = canJid.endsWith('@lid');
                        await supabase
                            .from('whatsapp_chats')
                            .upsert({
                                tenant_id: TENANT_ID,
                                chat_jid: canJid,
                                phone_number: isLid ? null : canJid.split('@')[0],
                                chat_type: getChatType(canJid),
                                ...chatMeta
                            }, { onConflict: 'tenant_id,chat_jid' });
                    }
                } catch (dbErr) {
                    console.error('[send-message] Erro persistência imediata:', dbErr.message);
                    batchFlusher.queueMessage(msgRecord);
                }
            });

            // Sincroniza leitura das mensagens anteriores no Meta/Baileys para não acumular unreadCount stale
            void markChatReadInDbAndWa(canJid).catch((err) => {
                console.error('[send-message markRead]:', err.message);
            });
        } else {
            batchFlusher.queueMessage(msgRecord);
        }

        res.json({
            success: true,
            messageId: msgId,
            chatJid: canJid,
            status: initialStatus,
            timestamp
        });
    } catch (err) {
        console.error('Erro ao enviar mensagem:', err);
        res.status(500).json({ error: 'Erro ao disparar mensagem: ' + err.message });
    }
});

// Fallback de download direto de mídia (lê bucket privado via service_role sem redirect público)
app.get('/api/whatsapp/media/:chatId/:msgId', async (req, res) => {
    const chatId = sanitizeJid(req.params.chatId) || String(req.params.chatId || '').trim();
    const msgId = String(req.params.msgId || '').trim();
    if (!chatId || !msgId || !/^[a-zA-Z0-9_.-]{1,120}$/.test(msgId)) {
        return res.status(400).json({ error: 'Parâmetros chatId e msgId inválidos.' });
    }

    try {
        const { data: msg } = await supabase
            .from('whatsapp_messages')
            .select('raw_message, media_url, media_mime')
            .eq('tenant_id', TENANT_ID)
            .eq('message_id', msgId)
            .maybeSingle();

        if (msg?.media_url) {
            const storagePath = extractWhatsappMediaObjectPath(msg.media_url);
            if (storagePath && storagePath.startsWith(`${TENANT_ID}/`) && !storagePath.includes('..')) {
                const { data: fileBlob, error: dlErr } = await supabase.storage
                    .from('whatsapp-media')
                    .download(storagePath);

                if (!dlErr && fileBlob) {
                    const arrayBuf = await fileBlob.arrayBuffer();
                    const rawMime = msg.media_mime || fileBlob.type || 'application/octet-stream';
                    const isActive = /svg|html|xml/i.test(rawMime) || /\.(svg|html?|xml)$/i.test(storagePath);
                    res.set('Content-Type', isActive ? 'application/octet-stream' : rawMime);
                    res.set('X-Content-Type-Options', 'nosniff');
                    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
                    res.set('Cache-Control', 'private, max-age=3600');
                    if (isActive) {
                        res.set('Content-Disposition', 'attachment');
                    }
                    return res.send(Buffer.from(arrayBuf));
                }
            }
        }

        if (!msg || !msg.raw_message) {
            return res.status(404).json({ error: 'Mídia não encontrada.' });
        }

        const buffer = await downloadMediaMessage(
            { key: { id: msgId, remoteJid: chatId }, message: msg.raw_message },
            'buffer',
            {},
            { logger: pino({ level: 'silent' }) }
        );

        const rawMime = msg.media_mime || 'application/octet-stream';
        const isActive = /svg|html|xml/i.test(rawMime);
        res.set('Content-Type', isActive ? 'application/octet-stream' : rawMime);
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('Content-Security-Policy', "default-src 'none'; sandbox");
        res.set('Cache-Control', 'private, max-age=3600');
        if (isActive) {
            res.set('Content-Disposition', 'attachment');
        }
        res.send(buffer);
    } catch (e) {
        console.error('Erro ao baixar mídia:', e);
        res.status(500).json({ error: 'Falha ao baixar mídia.' });
    }
});

// Pareamento via Código de Telefone
app.post('/api/whatsapp/pair-code', async (req, res) => {
    try {
        let { phoneNumber: pn } = req.body;
        if (!pn) return res.status(400).json({ error: 'Número de telefone é obrigatório.' });

        let clean = pn.replace(/\D/g, '');
        if (!clean.startsWith('55') && clean.length <= 11) clean = '55' + clean;

        if (!sock) {
            await connectToWhatsApp();
            let attempts = 0;
            while (sock?.ws?.readyState !== 1 && attempts < 20) {
                await new Promise(r => setTimeout(r, 500));
                attempts++;
            }
        }

        if (sock?.authState?.creds?.registered) {
            return res.status(400).json({ error: 'WhatsApp já registrado nesta sessão.' });
        }

        const code = await sock.requestPairingCode(clean);
        res.json({ success: true, code, phoneNumber: clean });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Metadados de Grupo
app.get('/api/whatsapp/group-metadata', async (req, res) => {
    const jid = sanitizeJid(req.query.jid);
    if (!jid) return res.status(400).json({ error: 'JID válido obrigatório' });

    try {
        if (groupsMetadataMap.has(jid)) {
            const cached = groupsMetadataMap.get(jid);
            if (Date.now() - (cached._cachedAt || 0) < 60000) return res.json(cached);
        }

        if (sock && connectionStatus === 'connected' && jid.endsWith('@g.us')) {
            const meta = await sock.groupMetadata(jid).catch(() => null);
            if (meta) {
                const enriched = {
                    id: meta.id,
                    subject: meta.subject,
                    creation: meta.creation ? new Date(meta.creation * 1000).toLocaleDateString('pt-BR') : null,
                    owner: meta.owner ? meta.owner.split('@')[0] : null,
                    desc: meta.desc || 'Nenhuma descrição informada.',
                    size: meta.size || meta.participants?.length || 0,
                    participants: (meta.participants || []).map(p => ({
                        id: p.id,
                        phoneNumber: p.id.split('@')[0],
                        name: contactsMap.get(p.id) || p.id.split('@')[0],
                        isAdmin: p.admin === 'admin' || p.admin === 'superadmin'
                    })),
                    _cachedAt: Date.now()
                };
                groupsMetadataMap.set(jid, enriched);
                return res.json(enriched);
            }
        }
    } catch (e) {}

    res.json({ id: jid, subject: 'Grupo do WhatsApp', desc: 'Grupo sincronizado.', participants: [] });
});

// Endpoint de Avatar do WhatsApp (Foto do contato ou grupo)
app.get('/api/whatsapp/avatar', async (req, res) => {
    const jid = sanitizeJid(req.query.jid);
    const forceRefresh = req.query.refresh === 'true';
    if (!jid) return res.status(400).json({ url: null });

    try {
        if (!forceRefresh && profilePicsMap.has(jid) && profilePicsMap.get(jid)) {
            return res.json({ url: profilePicsMap.get(jid) });
        }

        if (sock && connectionStatus === 'connected') {
            const canJid = resolveCanonicalJid({ remoteJid: jid });
            let url = null;
            try {
                url = await sock.profilePictureUrl(canJid, 'image');
            } catch {
                if (jid !== canJid) {
                    try {
                        url = await sock.profilePictureUrl(jid, 'image');
                    } catch {}
                }
            }

            if (url) {
                profilePicsMap.set(jid, url);
                profilePicsMap.set(canJid, url);

                // Persistir no Supabase em background
                if (supabase) {
                    supabase.from('whatsapp_chats')
                        .update({ avatar_url: url, updated_at: new Date().toISOString() })
                        .eq('tenant_id', TENANT_ID)
                        .or(`chat_jid.eq.${canJid},chat_jid.eq.${jid}`)
                        .then(() => {});
                }

                return res.json({ url });
            } else if (forceRefresh) {
                // Se solicitou refresh e não há foto pública, remove do cache em memória e limpa do banco
                profilePicsMap.delete(jid);
                profilePicsMap.delete(canJid);
                if (supabase) {
                    supabase.from('whatsapp_chats')
                        .update({ avatar_url: null, updated_at: new Date().toISOString() })
                        .eq('tenant_id', TENANT_ID)
                        .or(`chat_jid.eq.${canJid},chat_jid.eq.${jid}`)
                        .then(() => {});
                }
            }
        }
    } catch (e) {
        console.error('[Avatar Error]:', e.message);
    }

    res.json({ url: null });
});

// Informações de Contato
app.get('/api/whatsapp/contact-info', async (req, res) => {
    const jid = sanitizeJid(req.query.jid);
    if (!jid) return res.status(400).json({ error: 'JID válido obrigatório' });

    let status = null;
    let businessProfile = null;
    let profilePic = profilePicsMap.get(jid) || null;

    try {
        if (sock && connectionStatus === 'connected' && !jid.endsWith('@g.us')) {
            status = await sock.fetchStatus(jid).catch(() => null);
            if (!profilePic) {
                profilePic = await sock.profilePictureUrl(jid, 'image').catch(() => null);
                if (profilePic) {
                    profilePicsMap.set(jid, profilePic);
                    if (supabase) {
                        supabase.from('whatsapp_chats')
                            .update({ avatar_url: profilePic, updated_at: new Date().toISOString() })
                            .eq('tenant_id', TENANT_ID)
                            .or(`chat_jid.eq.${jid},phone_number.eq.${jid.split('@')[0]}`)
                            .then(() => {});
                    }
                }
            }
            businessProfile = await sock.getBusinessProfile(jid).catch(() => null);
        }
    } catch (e) {}

    const contactName = contactsMap.get(jid);
    res.json({
        id: jid,
        name: contactName || jid.split('@')[0],
        phoneNumber: jid.split('@')[0],
        type: businessProfile ? 'business' : getChatType(jid),
        isBusiness: Boolean(businessProfile),
        statusText: status?.status || (businessProfile?.description ? businessProfile.description.slice(0, 80) : "Disponível"),
        statusDate: status?.setAt ? new Date(status.setAt).toLocaleDateString('pt-BR') : null,
        avatarUrl: profilePic,
        businessProfile: businessProfile ? {
            description: businessProfile.description || null,
            category: businessProfile.category || "Conta Comercial",
            email: businessProfile.email || null,
            website: businessProfile.website || []
        } : null
    });
});

app.post('/api/whatsapp/disconnect', async (req, res) => {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (sock) {
        try {
            sock.ev.removeAllListeners('connection.update');
            sock.logout();
        } catch (e) {}
        sock = null;
    }
    connectionStatus = 'disconnected';
    currentQrCode = null;
    phoneNumber = null;
    supabase.from('whatsapp_sessions').upsert({
        tenant_id: TENANT_ID,
        status: 'disconnected',
        last_qr_code: null,
        connected_phone: null,
        updated_at: new Date().toISOString()
    }, { onConflict: 'tenant_id' }).then(() => {});
    if (supabaseAuthState) await supabaseAuthState.clearSession();
    scheduleReconnect(2000);
    res.json({ success: true, message: 'Sessão desconectada e reiniciando limpa.' });
});

app.post('/api/whatsapp/connect', async (req, res) => {
    try {
        if (connectionStatus === 'connected') {
            return res.json({ 
                success: true, 
                message: 'WhatsApp já está conectado.', 
                status: 'connected', 
                number: phoneNumber 
            });
        }
        
        if (currentQrCode) {
            connectionStatus = 'qrcode';
            return res.json({ 
                success: true, 
                message: 'QR Code ativo pronto para leitura.', 
                status: 'qrcode', 
                qr: currentQrCode 
            });
        }

        if (isConnecting) {
            return res.json({
                success: true,
                message: 'Conexão já em inicialização.',
                status: connectionStatus,
                qr: currentQrCode
            });
        }

        connectionStatus = 'connecting';
        await connectToWhatsApp();
        res.json({ success: true, message: 'Novo socket Baileys inicializado.', status: connectionStatus, qr: currentQrCode });
    } catch (err) {
        console.error('[Connect API Error]:', err);
        res.status(500).json({ error: err.message });
    }
});

let isShuttingDown = false;

const PORT = process.env.PORT || 7860;
const server = app.listen(PORT, () => {
    console.log(`WhatsApp Server com Persistência Supabase rodando na porta ${PORT}`);
});

async function gracefulShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[Shutdown] Sinal ${signal} recebido. Encerrando conexões com segurança...`);

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    if (batchFlusher?.timer) {
        clearInterval(batchFlusher.timer);
        batchFlusher.timer = null;
    }

    const forceExitTimer = setTimeout(() => {
        console.warn('[Shutdown] Timeout ao encerrar; forçando saída.');
        process.exit(0);
    }, 5000);
    if (typeof forceExitTimer.unref === 'function') {
        forceExitTimer.unref();
    }

    try {
        if (batchFlusher && typeof batchFlusher.flush === 'function') {
            await batchFlusher.flush();
        }
    } catch (err) {
        console.error('[Shutdown] Erro ao descarregar BatchFlusher:', err.message);
    }

    if (sock) {
        try {
            sock.ev.removeAllListeners('connection.update');
            sock.end(undefined);
        } catch (err) {
            console.warn('[Shutdown] Aviso ao fechar socket Baileys:', err.message);
        }
        sock = null;
    }

    server.close(() => {
        console.log('[Shutdown] Servidor HTTP encerrado.');
        process.exit(0);
    });
}

process.on('SIGTERM', () => {
    void gracefulShutdown('SIGTERM');
});

process.on('SIGINT', () => {
    void gracefulShutdown('SIGINT');
});
