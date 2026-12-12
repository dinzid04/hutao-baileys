"use strict"; 
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
}; 
Object.defineProperty(exports, "__esModule", { value: true });
exports.makeMessagesSocket = void 0;
const boom_1 = require("@hapi/boom");
const node_cache_1 = __importDefault(require("node-cache"));
const WAProto_1 = require("../../WAProto");
const Defaults_1 = require("../Defaults");
const Types_1 = require("../Types");
const Utils_1 = require("../Utils");
const link_preview_1 = require("../Utils/link-preview");
const WABinary_1 = require("../WABinary");
const newsletter_1 = require("./newsletter");
const WAUSync_1 = require("../WAUSync");
const ClutchHandler = require('./clutch-handler');
const crypto = require('crypto');

const { Button, ButtonV2, Carousel, AIRich } = require("../Utils/MessageBuilder");
const makeMessagesSocket = (config) => {
    const {
        logger,
        linkPreviewImageThumbnailWidth, 
        generateHighQualityLinkPreview,
        options: axiosOptions,
        patchMessageBeforeSending
    } = config;
    const sock = (0, newsletter_1.makeNewsletterSocket)(config);
    const {
        ev, 
        authState, 
        processingMutex, 
        signalRepository, 
        upsertMessage,
        query,
        fetchPrivacySettings,
        sendNode, 
        groupMetadata,
        groupToggleEphemeral,
        executeUSyncQuery
    } = sock;
    const userDevicesCache = config.userDevicesCache || new node_cache_1.default({
        stdTTL: Defaults_1.DEFAULT_CACHE_TTLS.USER_DEVICES,
        useClones: false
    });
    let mediaConn;
    const refreshMediaConn = async (forceGet = false) => {
        const media = await mediaConn;
        if (!media || forceGet || (new Date().getTime() - media.fetchDate.getTime()) > media.ttl * 1000) {
            mediaConn = (async () => {
                const result = await query({
                    tag: 'iq',
                    attrs: {
                        type: 'set',
                        xmlns: 'w:m',
                        to: WABinary_1.S_WHATSAPP_NET,
                    },
                    content: [{ tag: 'media_conn', attrs: {} }]
                });
                const mediaConnNode = WABinary_1.getBinaryNodeChild(result, 'media_conn');
                const node = {
                    hosts: WABinary_1.getBinaryNodeChildren(mediaConnNode, 'host').map(({ attrs }) => ({
                        hostname: attrs.hostname,
                        maxContentLengthBytes: +attrs.maxContentLengthBytes,
                    })),
                    auth: mediaConnNode.attrs.auth,
                    ttl: +mediaConnNode.attrs.ttl,
                    fetchDate: new Date()
                };
                logger.debug('fetched media conn');
                return node;
            })();
        }
        return mediaConn;
    };
    const sendReceipt = async (jid, participant, messageIds, type) => {
        const node = {
            tag: 'receipt',
            attrs: {
                id: messageIds[0],
            },
        };
        const isReadReceipt = type === 'read' || type === 'read-self';
        if (isReadReceipt) {
            node.attrs.t = (0, Utils_1.unixTimestampSeconds)().toString();
        }
        if (type === 'sender' && WABinary_1.isJidUser(jid)) {
            node.attrs.recipient = jid;
            node.attrs.to = participant;
        }
        else {
            node.attrs.to = jid;
            if (participant) {
                node.attrs.participant = participant;
            }
        }
        if (type) {
            node.attrs.type = WABinary_1.isJidNewsLetter(jid) ? 'read-self' : type;
        }
        const remainingMessageIds = messageIds.slice(1);
        if (remainingMessageIds.length) {
            node.content = [
                {
                    tag: 'list',
                    attrs: {},
                    content: remainingMessageIds.map(id => ({
                        tag: 'item',
                        attrs: { id }
                    }))
                }
            ];
        }
        logger.debug({ attrs: node.attrs, messageIds }, 'sending receipt for messages');
        await sendNode(node);
    };
    const sendReceipts = async (keys, type) => {
        const recps = (0, Utils_1.aggregateMessageKeysNotFromMe)(keys);
        for (const { jid, participant, messageIds } of recps) {
            await sendReceipt(jid, participant, messageIds, type);
        }
    };
    const readMessages = async (keys) => {
        const privacySettings = await fetchPrivacySettings();
        const readType = privacySettings.readreceipts === 'all' ? 'read' : 'read-self';
        await sendReceipts(keys, readType);
    };
    const getUSyncDevices = async (jids, useCache, ignoreZeroDevices) => {
        const deviceResults = []
        if (!useCache) {
            logger.debug('not using cache for devices')
        }
        const toFetch = []
        jids = Array.from(new Set(jids))
        for (let jid of jids) {
            const user = WABinary_1.jidDecode(jid)?.user
            jid = WABinary_1.jidNormalizedUser(jid)
            if (useCache) {
                const devices = userDevicesCache.get(user)
                if (devices) {
                    deviceResults.push(...devices)
                    logger.trace({ user }, 'using cache for devices')
                }
                else {
                    toFetch.push(jid)
                }
            }
            else {
                toFetch.push(jid)
            }
        }
        if (!toFetch.length) {
            return deviceResults
        }
        // [patch-usync-chunked]
        const _usyncChunkSize = 100;
        for (let _ui = 0; _ui < toFetch.length; _ui += _usyncChunkSize) {
            const _chunk = toFetch.slice(_ui, _ui + _usyncChunkSize);
            try {
                const query = new WAUSync_1.USyncQuery()
                    .withContext('message')
                    .withDeviceProtocol();
                for (const jid of _chunk) {
                    query.withUser(new WAUSync_1.USyncUser().withId(jid));
                }
                const result = await executeUSyncQuery(query);
                if (result) {
                    const extracted = Utils_1.extractDeviceJids(result?.list, authState.creds.me.id, ignoreZeroDevices, authState.creds.me?.lid);
                    const deviceMap = {};
                    for (const item of extracted) {
                        if (item.device === 99) continue;
                        deviceMap[item.user] = deviceMap[item.user] || [];
                        deviceMap[item.user].push(item);
                        deviceResults.push(item);
                    }
                    for (const key in deviceMap) {
                        if (deviceMap[key] && deviceMap[key].length > 0) {
                            userDevicesCache.set(key, deviceMap[key]);
                        }
                    }
                }
            } catch (usyncErr) {
                logger.warn({ err: usyncErr?.message, count: _chunk.length }, 'usync chunk failed');
            }
        }
        return deviceResults
    }
    const assertSessions = async (jids, force) => {
        let didFetchNewSession = false;
        let jidsRequiringFetch = [];
        if (force) {
            jidsRequiringFetch = jids;
        }
        else {
            const addrs = jids.map(jid => (signalRepository
                .jidToSignalProtocolAddress(jid)));
            const sessions = await authState.keys.get('session', addrs);
            for (const jid of jids) {
                const signalId = signalRepository
                    .jidToSignalProtocolAddress(jid);
                if (!sessions[signalId]) {
                    jidsRequiringFetch.push(jid);
                }
            }
        }
        // [patch-assert-sessions-chunked]
        if (jidsRequiringFetch.length) {
            const _uniqueJids = Array.from(new Set(jidsRequiringFetch));
            logger.debug({ count: _uniqueJids.length }, 'fetching sessions');
            const _sessChunkSize = 50;
            for (let _si = 0; _si < _uniqueJids.length; _si += _sessChunkSize) {
                const _batch = _uniqueJids.slice(_si, _si + _sessChunkSize);
                try {
                    const result = await query({
                        tag: 'iq',
                        attrs: {
                            xmlns: 'encrypt',
                            type: 'get',
                            to: WABinary_1.S_WHATSAPP_NET,
                        },
                        content: [
                            {
                                tag: 'key',
                                attrs: {},
                                content: _batch.map(jid => ({
                                    tag: 'user',
                                    attrs: { jid },
                                }))
                            }
                        ]
                    });
                    await (0, Utils_1.parseAndInjectE2ESessions)(result, signalRepository);
                    didFetchNewSession = true;
                } catch (sessErr) {
                    logger.warn({ err: sessErr?.message, batchSize: _batch.length }, 'assertSessions batch failed');
                }
            }
        }
        return didFetchNewSession;
    };
    const sendPeerDataOperationMessage = async (pdoMessage) => {
        if (!authState.creds.me?.id) {
            throw new boom_1.Boom('Not authenticated')
        }
        const protocolMessage = {
            protocolMessage: {
                peerDataOperationRequestMessage: pdoMessage,
                type: WAProto_1.proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
            }
        };
        const meJid = WABinary_1.jidNormalizedUser(authState.creds.me.id);
        const msgId = await relayMessage(meJid, protocolMessage, {
            additionalAttributes: {
                category: 'peer',
                push_priority: 'high_force',
            },
        });
        return msgId;
    };
    const createParticipantNodes = async (jids, message, extraAttrs) => {
        const patched = await patchMessageBeforeSending(message, jids);
        const bytes = (0, Utils_1.encodeWAMessage)(patched);
        let shouldIncludeDeviceIdentity = false;
        // [patch-participant-resilient]
        let _lastEncErr = null;
        const _rawNodes = await Promise.all(jids.map(async (jid) => {
            try {
                const { type, ciphertext } = await signalRepository
                    .encryptMessage({ jid, data: bytes });
                if (type === 'pkmsg') {
                    shouldIncludeDeviceIdentity = true;
                }
                return {
                    tag: 'to',
                    attrs: { jid },
                    content: [{
                            tag: 'enc',
                            attrs: {
                                v: '2',
                                type,
                                ...extraAttrs || {}
                            },
                            content: ciphertext
                        }]
                };
            } catch (encErr) {
                _lastEncErr = encErr;
                logger.warn({ jid, err: encErr?.message }, 'skip failed participant encryption');
                return null;
            }
        }));
        const nodes = _rawNodes.filter(Boolean);
        if (jids.length > 0 && nodes.length === 0 && _lastEncErr) {
            throw _lastEncErr;
        }
        return { nodes, shouldIncludeDeviceIdentity };
    };
    const relayMessage = async (jid, message, { messageId: msgId, participant, additionalAttributes, additionalNodes, useUserDevicesCache, cachedGroupMetadata, useCachedGroupMetadata, statusJidList, AI = false }) => {
        // [patch-relay-e2ee-v2]
        const meId = authState.creds.me.id;
        const meLid = authState.creds.me?.lid;
        const isRetryResend = Boolean(participant && participant.jid);
        let shouldIncludeDeviceIdentity = isRetryResend;
        let didPushAdditional = false;
        const { user, server } = WABinary_1.jidDecode(jid);
        const statusJid = 'status@broadcast';
        const isGroup = server === 'g.us';
        const isStatus = jid === statusJid;
        const isLid = server === 'lid';
        const isPrivate = server === 's.whatsapp.net';
        const isNewsletter = server === 'newsletter';
        msgId = msgId || (0, Utils_1.generateMessageID)();
        useUserDevicesCache = useUserDevicesCache !== false;
        useCachedGroupMetadata = useCachedGroupMetadata !== false && !isStatus;
        const participants = [];
        const destinationJid = (!isStatus) ? WABinary_1.jidEncode(user, isLid ? 'lid' : isGroup ? 'g.us' : isNewsletter ? 'newsletter' : 's.whatsapp.net') : statusJid;
        const binaryNodeContent = [];
        const devices = [];
        const meMsg = {
            deviceSentMessage: {
                destinationJid,
                message
            }
        };
        const extraAttrs = {};
        const messages = Utils_1.normalizeMessageContent(message);
        const buttonType = getButtonType(messages);
        if (participant) {
            if (!isGroup && !isStatus) {
                additionalAttributes = { ...additionalAttributes, 'device_fanout': 'false' };
            }
            const { user: pUser, device: pDevice, server: pServer } = WABinary_1.jidDecode(participant.jid);
            devices.push({ user: pUser, device: pDevice, server: pServer });
        }
        await authState.keys.transaction(async () => {
            // [patch-chat-theme] code founded by - @DanuZz
            const isChatTheme = (messages?.protocolMessage?.type === 34 || message?.protocolMessage?.type === 34);
            const mediaType = isChatTheme ? 'chat_theme' : getMediaType(messages);
            if (mediaType) {
                extraAttrs['mediatype'] = mediaType;
            }
            if (messages.pinInChatMessage || messages.keepInChatMessage || message.reactionMessage || message.protocolMessage?.editedMessage) {
                extraAttrs['decrypt-fail'] = 'hide';
            }
            if (messages.interactiveResponseMessage?.nativeFlowResponseMessage) {
                extraAttrs['native_flow_name'] = messages.interactiveResponseMessage?.nativeFlowResponseMessage.name;
            }
            if (!isNewsletter && !isRetryResend && typeof Utils_1.isViewOnceMessage === 'function' && Utils_1.isViewOnceMessage(message)) {
                binaryNodeContent.push({
                    tag: 'meta',
                    attrs: { view_once: 'true' },
                    content: undefined
                });
            }
            if ((isGroup || isStatus) && !isRetryResend) {
                const [groupData, senderKeyMap] = await Promise.all([
                    (async () => {
                        let groupData = useCachedGroupMetadata && cachedGroupMetadata ? await cachedGroupMetadata(jid) : undefined;
                        if (groupData) {
                            logger.trace({ jid, participants: groupData.participants.length }, 'using cached group metadata');
                        }
                        else if (!isStatus) {
                            groupData = await groupMetadata(jid);
                        }
                        return groupData;
                    })(),
                    (async () => {
                        if (!participant && !isStatus) {
                            const result = await authState.keys.get('sender-key-memory', [jid]);
                            return result[jid] || {};
                        }
                        return {};
                    })()
                ]);
                const participantsList = (groupData && !isStatus) ? groupData.participants.map(p => p.id) : [];
                if (isStatus && statusJidList) {
                    participantsList.push(...statusJidList);
                }
                const additionalDevices = await getUSyncDevices(participantsList, !!useUserDevicesCache, false);
                devices.push(...additionalDevices);
                const groupAddressingMode = (groupData && groupData.addressingMode) || 'pn';
                if (isGroup && groupData && groupData.addressingMode) {
                    additionalAttributes = { ...additionalAttributes, addressing_mode: groupData.addressingMode };
                }
                const groupSenderIdentity = (groupAddressingMode === 'lid' && meLid) ? meLid : meId;
                let _hasOwnSenderKey = true;
                if (!isStatus && typeof signalRepository.hasSenderKey === 'function') {
                    try {
                        _hasOwnSenderKey = await signalRepository.hasSenderKey({ group: destinationJid, meId: groupSenderIdentity });
                    } catch (_) {
                        _hasOwnSenderKey = true;
                    }
                }
                const effectiveSenderKeyMap = _hasOwnSenderKey ? { ...senderKeyMap } : {};
                const patched = await patchMessageBeforeSending(message, devices.map(d => WABinary_1.jidEncode(d.user, d.server || (groupAddressingMode === 'lid' ? 'lid' : 's.whatsapp.net'), d.device)));
                const bytes = Utils_1.encodeWAMessage(patched);
                const { ciphertext, senderKeyDistributionMessage } = await signalRepository.encryptGroupMessage({
                    group: destinationJid,
                    data: bytes,
                    meId: groupSenderIdentity,
                });
                const senderKeyJids = [];
                const seenSkJids = new Set();
                for (const { user: dUser, device: dDevice, server: devServer } of devices) {
                    if (dDevice === 99) continue;
                    const devJid = WABinary_1.jidEncode(dUser, devServer || (groupAddressingMode === 'lid' ? 'lid' : 's.whatsapp.net'), dDevice);
                    if (seenSkJids.has(devJid)) continue;
                    seenSkJids.add(devJid);
                    if (!effectiveSenderKeyMap[devJid]) {
                        senderKeyJids.push(devJid);
                        effectiveSenderKeyMap[devJid] = true;
                    }
                }
                if (senderKeyJids.length) {
                    logger.debug({ senderKeyJids }, 'sending new sender key');
                    const senderKeyMsg = {
                        senderKeyDistributionMessage: {
                            axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage,
                            groupId: destinationJid
                        }
                    };
                    await assertSessions(senderKeyJids, false);
                    const result = await createParticipantNodes(senderKeyJids, senderKeyMsg, extraAttrs);
                    shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity;
                    participants.push(...result.nodes);
                }
                binaryNodeContent.push({
                    tag: 'enc',
                    attrs: { v: '2', type: 'skmsg', ...extraAttrs },
                    content: ciphertext
                });
                if (!isStatus) {
                    await authState.keys.set({ 'sender-key-memory': { [jid]: effectiveSenderKeyMap } });
                }
            }
            else if (isNewsletter) {
                if (message.protocolMessage?.editedMessage) {
                    msgId = message.protocolMessage.key?.id;
                    message = message.protocolMessage.editedMessage;
                }
                if (message.protocolMessage?.type === WAProto_1.proto.Message.ProtocolMessage.Type.REVOKE) {
                    msgId = message.protocolMessage.key?.id;
                    message = {};
                }
                const patched = await patchMessageBeforeSending(message, []);
                const bytes = Utils_1.encodeNewsletterMessage(patched);
                binaryNodeContent.push({
                    tag: 'plaintext',
                    attrs: extraAttrs ? extraAttrs : {},
                    content: bytes
                });
            }
            else if (!isRetryResend) {
                const { user: mePnUser, device: mePnDevice } = WABinary_1.jidDecode(meId) || {};
                const { user: meLidUser, device: meLidDevice } = meLid ? (WABinary_1.jidDecode(meLid) || {}) : {};
                const ownId = (isLid && meLid) ? meLid : meId;
                const ownUser = WABinary_1.jidDecode(ownId)?.user || mePnUser;
                const ownServer = isLid ? 'lid' : 's.whatsapp.net';
                if (additionalAttributes?.['category'] === 'peer') {
                    devices.push({ user, server: ownServer });
                    if (user !== ownUser) {
                        devices.push({ user: ownUser, server: ownServer });
                    }
                }
                else {
                    const senderIdentity = WABinary_1.jidEncode(ownUser, ownServer);
                    const additionalDevices = await getUSyncDevices([senderIdentity, jid], !!useUserDevicesCache, false);
                    devices.push(...additionalDevices);
                    const hasTargetDev = devices.some(d => d.user === user);
                    if (!hasTargetDev) {
                        devices.push({ user, device: 0, server: ownServer });
                    }
                }
                const allJids = [];
                const meJids = [];
                const otherJids = [];
                const seenDmJids = new Set();
                for (const { user: dUser, device: dDevice, server: devServer } of devices) {
                    if (dDevice === 99) continue;
                    const isMe = dUser === mePnUser || (Boolean(meLidUser) && dUser === meLidUser);
                    const isExactSelf = (dUser === mePnUser && (dDevice || 0) === (mePnDevice || 0))
                        || (Boolean(meLidUser) && dUser === meLidUser && (dDevice || 0) === (typeof meLidDevice === 'number' ? meLidDevice : (mePnDevice || 0)));
                    if (isExactSelf) continue;
                    const resolvedServer = devServer || ownServer;
                    const devJid = WABinary_1.jidEncode(dUser, resolvedServer, dDevice);
                    if (seenDmJids.has(devJid)) continue;
                    seenDmJids.add(devJid);
                    if (isMe) {
                        meJids.push(devJid);
                    }
                    else {
                        otherJids.push(devJid);
                    }
                    allJids.push(devJid);
                }
                await assertSessions(allJids, false);
                const [{ nodes: meNodes, shouldIncludeDeviceIdentity: s1 }, { nodes: otherNodes, shouldIncludeDeviceIdentity: s2 }] = await Promise.all([
                    createParticipantNodes(meJids, meMsg, extraAttrs),
                    createParticipantNodes(otherJids, message, extraAttrs)
                ]);
                participants.push(...meNodes);
                participants.push(...otherNodes);
                shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2;
            }
            if (isRetryResend) {
                const targetPartJid = participant.jid;
                const isPartLid = WABinary_1.isLidUser(targetPartJid);
                const isMePart = WABinary_1.areJidsSameUser(targetPartJid, isPartLid ? (meLid || meId) : meId)
                    || WABinary_1.areJidsSameUser(targetPartJid, meId)
                    || (meLid ? WABinary_1.areJidsSameUser(targetPartJid, meLid) : false);
                let messageToSend = message;
                if (isGroup || isStatus) {
                    let groupSenderIdentity = undefined;
                    if (typeof signalRepository.hasSenderKey === 'function') {
                        if (meLid && await signalRepository.hasSenderKey({ group: destinationJid, meId: meLid })) {
                            groupSenderIdentity = meLid;
                        } else if (await signalRepository.hasSenderKey({ group: destinationJid, meId })) {
                            groupSenderIdentity = meId;
                        } else {
                            groupSenderIdentity = (isPartLid && meLid) ? meLid : meId;
                        }
                    } else {
                        groupSenderIdentity = (isPartLid && meLid) ? meLid : meId;
                    }
                    if (groupSenderIdentity && typeof signalRepository.getSenderKeyDistributionMessage === 'function') {
                        try {
                            const skdm = await signalRepository.getSenderKeyDistributionMessage({
                                group: destinationJid,
                                meId: groupSenderIdentity
                            });
                            messageToSend = {
                                ...message,
                                senderKeyDistributionMessage: {
                                    groupId: destinationJid,
                                    axolotlSenderKeyDistributionMessage: skdm
                                }
                            };
                        } catch (skdmErr) {
                            logger.warn({ err: skdmErr?.message, jid: destinationJid }, 'failed to attach SKDM on retry');
                        }
                    }
                    if (isGroup && isPartLid && !additionalAttributes?.addressing_mode) {
                        additionalAttributes = { ...additionalAttributes, addressing_mode: 'lid' };
                    }
                }
                const encodedRetryMsg = isMePart
                    ? Utils_1.encodeWAMessage({
                        deviceSentMessage: {
                            destinationJid,
                            message: messageToSend
                        }
                    })
                    : Utils_1.encodeWAMessage(messageToSend);
                await assertSessions([targetPartJid], false);
                const { type: retryEncType, ciphertext: retryCiphertext } = await signalRepository.encryptMessage({
                    data: encodedRetryMsg,
                    jid: targetPartJid
                });
                binaryNodeContent.push({
                    tag: 'enc',
                    attrs: {
                        v: '2',
                        type: retryEncType,
                        ...extraAttrs,
                        count: String(participant.count || 1)
                    },
                    content: retryCiphertext
                });
            }
            if (participants.length) {
                if (additionalAttributes?.['category'] === 'peer') {
                    const peerNode = participants[0]?.content?.[0];
                    if (peerNode) {
                        binaryNodeContent.push(peerNode);
                    }
                }
                else {
                    binaryNodeContent.push({
                        tag: 'participants',
                        attrs: {},
                        content: participants
                    });
                }
            }
            const stanza = {
                tag: 'message',
                attrs: {
                    id: msgId,
                    type: getTypeMessage(messages),
                    ...(additionalAttributes || {})
                },
                content: binaryNodeContent
            };
            if (participant) {
                if (WABinary_1.isJidGroup(destinationJid)) {
                    stanza.attrs.to = destinationJid;
                    stanza.attrs.participant = participant.jid;
                }
                else if (WABinary_1.areJidsSameUser(participant.jid, meId) || (meLid && WABinary_1.areJidsSameUser(participant.jid, meLid))) {
                    stanza.attrs.to = participant.jid;
                    stanza.attrs.recipient = destinationJid;
                }
                else {
                    stanza.attrs.to = participant.jid;
                }
            }
            else {
                stanza.attrs.to = destinationJid;
            }
            if (shouldIncludeDeviceIdentity) {
                stanza.content.push({
                    tag: 'device-identity',
                    attrs: {},
                    content: (0, Utils_1.encodeSignedDeviceIdentity)(authState.creds.account, true)
                });
                logger.debug({ jid }, 'adding device identity');
            }
            if (AI && isPrivate && !isRetryResend) {
                const botNode = {
                    tag: 'bot',
                    attrs: {
                        biz_bot: '1'
                    }
                };
                const filteredBizBot = WABinary_1.getBinaryNodeFilter(additionalNodes ? additionalNodes : []);
                if (filteredBizBot) {
                    stanza.content.push(...additionalNodes);
                    didPushAdditional = true;
                }
                else {
                    stanza.content.push(botNode);
                }
            }
            if (!isNewsletter && buttonType && !isStatus && !isRetryResend) {
                const content = WABinary_1.getAdditionalNode(buttonType);
                const filteredNode = WABinary_1.getBinaryNodeFilter(additionalNodes);
                if (filteredNode) {
                    didPushAdditional = true;
                    stanza.content.push(...additionalNodes);
                }
                else {
                    stanza.content.push(...content);
                }
                logger.debug({ jid }, 'adding business node');
            }
            if (!didPushAdditional && additionalNodes && additionalNodes.length > 0 && !isRetryResend) {
                stanza.content.push(...additionalNodes);
            }
            if (!isRetryResend && !isNewsletter && msgId && message) {
                global._baileysSentCache = global._baileysSentCache || new Map();
                global._baileysSentCache.set(msgId, { msg: message, jid: destinationJid, ts: Date.now() });
                if (global._baileysSentCache.size > 3500) {
                    const _oldestSentKey = global._baileysSentCache.keys().next().value;
                    global._baileysSentCache.delete(_oldestSentKey);
                }
            }
            logger.debug({ msgId, isRetryResend }, `sending message to ${participants.length || 1} devices`);
            await sendNode(stanza);
        });
        message = Types_1.WAProto.Message.fromObject(message)
        const messageJSON = {
            key: {
                remoteJid: jid,
                fromMe: true,
                id: msgId
            },
            message: message,
            messageTimestamp: Utils_1.unixTimestampSeconds(new Date()),
            messageStubParameters: [],
            participant: WABinary_1.isJidGroup(jid) || WABinary_1.isJidStatusBroadcast(jid) ? meId : undefined,
            status: Types_1.WAMessageStatus.PENDING
        }
        return Types_1.WAProto.WebMessageInfo.fromObject(messageJSON);
    };
    const getTypeMessage = (msg) => {
        const message = Utils_1.normalizeMessageContent(msg);
        if (message.reactionMessage) {
            return 'reaction'
        }
        else if (getMediaType(message)) {
            return 'media'
        }
        else {
            return 'text'
        }
    }
    const getMediaType = (message) => {
        if (message.imageMessage) {
            return 'image'
        }
        else if (message.videoMessage) {
            return message.videoMessage.gifPlayback ? 'gif' : 'video'
        }
        else if (message.audioMessage) {
            return message.audioMessage.ptt ? 'ptt' : 'audio'
        }
        else if (message.contactMessage) {
            return 'vcard'
        }
        else if (message.documentMessage) {
            return 'document'
        }
        else if (message.contactsArrayMessage) {
            return 'contact_array'
        }
        else if (message.liveLocationMessage) {
            return 'livelocation'
        }
        else if (message.stickerMessage) {
            return 'sticker'
        }
        else if (message.stickerPackMessage) {
            return 'sticker_pack'
        }
        else if (message.listMessage) {
            return 'list'
        }
        else if (message.listResponseMessage) {
            return 'list_response'
        }
        else if (message.buttonsResponseMessage) {
            return 'buttons_response'
        }
        else if (message.orderMessage) {
            return 'order'
        }
        else if (message.productMessage) {
            return 'product'
        }
        else if (message.interactiveResponseMessage) {
            return 'native_flow_response'
        }
        else if (message.groupInviteMessage) {
            return 'url'
        }
        else if (/https:\/\/wa\.me\/p\/\d+\/\d+/.test(message.extendedTextMessage?.text)) {
            return 'productlink'
        }
    }
    const getButtonType = (message) => {
        if (message.listMessage) {
            return 'list'
        }
        else if (message.buttonsMessage) {
            return 'buttons'
        }
        else if (message.interactiveMessage?.nativeFlowMessage?.buttons?.[0]?.name === 'review_and_pay') {
            return 'review_and_pay'
        }
        else if (message.interactiveMessage?.nativeFlowMessage?.buttons?.[0]?.name === 'review_order') {
            return 'review_order'
        }
        else if (message.interactiveMessage?.nativeFlowMessage?.buttons?.[0]?.name === 'payment_info') {
            return 'payment_info'
        }
        else if (message.interactiveMessage?.nativeFlowMessage?.buttons?.[0]?.name === 'payment_status') {
            return 'payment_status'
        }
        else if (message.interactiveMessage?.nativeFlowMessage?.buttons?.[0]?.name === 'payment_method') {
            return 'payment_method'
        }
        else if (message.interactiveMessage && message.interactiveMessage?.nativeFlowMessage) {
            return 'interactive'
        }
        else if (message.interactiveMessage?.nativeFlowMessage) {
            return 'native_flow'
        }
    }
    const getPrivacyTokens = async (jids) => {
        const t = Utils_1.unixTimestampSeconds().toString();
        const result = await query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'privacy'
            },
            content: [
                {
                    tag: 'tokens',
                    attrs: {},
                    content: jids.map(jid => ({
                        tag: 'token',
                        attrs: {
                            jid: WABinary_1.jidNormalizedUser(jid),
                            t,
                            type: 'trusted_contact'
                        }
                    }))
                }
            ]
        });
        return result;
    }
    const waUploadToServer = (0, Utils_1.getWAUploadToServer)(config, refreshMediaConn);
    const rahmi = new ClutchHandler(Utils_1, waUploadToServer, relayMessage, config, sock);
    const waitForMsgMediaUpdate = (0, Utils_1.bindWaitForEvent)(ev, 'messages.media-update');
    const updateMemberLabel = async (jid, memberLabel = '', options = {}) => {
        const cleanLabel = memberLabel === undefined || memberLabel === null ? '' : String(memberLabel).slice(0, 30);
        const wantAdmin = Boolean(options?.showAdminBadge);
        const isDelete = Boolean(options?.isDelete) || (!cleanLabel && !wantAdmin);
        const msg = WAProto_1.proto.Message.fromObject({
            protocolMessage: {
                type: WAProto_1.proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE || 30,
                memberLabel: {
                    label: cleanLabel,
                    labelTimestamp: (0, Utils_1.unixTimestampSeconds)(),
                    ...(wantAdmin ? { showAdminBadge: true } : {})
                }
            }
        });
        return relayMessage(jid, msg, {
            AI: false,
            additionalNodes: [
                {
                    tag: 'meta',
                    attrs: {
                        tag_reason: isDelete ? 'user_delete' : 'user_update',
                        appdata: 'member_tag'
                    },
                    content: undefined
                }
            ]
        });
    };
    const removeMemberLabel = (jid, options = {}) => updateMemberLabel(jid, '', { ...options, isDelete: true, showAdminBadge: false });
    const retSock = {
        ...sock,
        getPrivacyTokens,
        assertSessions,
        relayMessage,
        updateMemberLabel,
        removeMemberLabel,
        sendReceipt,
        sendReceipts,
        rahmi,
        readMessages,
        refreshMediaConn,
        getUSyncDevices,
        createParticipantNodes,
        waUploadToServer,
        sendPeerDataOperationMessage,
        fetchPrivacySettings,
        updateMediaMessage: async (message) => {
            const content = (0, Utils_1.assertMediaContent)(message.message);
            const mediaKey = content.mediaKey;
            const meId = authState.creds.me.id;
            const node = (0, Utils_1.encryptMediaRetryRequest)(message.key, mediaKey, meId);
            let error = undefined;
            await Promise.all([
                sendNode(node),
                waitForMsgMediaUpdate(update => {
                    const result = update.find(c => c.key.id === message.key.id);
                    if (result) {
                        if (result.error) {
                            error = result.error;
                        }
                        else {
                            try {
                                const media = (0, Utils_1.decryptMediaRetryData)(result.media, mediaKey, result.key.id);
                                if (media.result !== WAProto_1.proto.MediaRetryNotification.ResultType.SUCCESS) {
                                    const resultStr = WAProto_1.proto.MediaRetryNotification.ResultType[media.result];
                                    throw new boom_1.Boom(`Media re-upload failed by device (${resultStr})`, { data: media, statusCode: (0, Utils_1.getStatusCodeForMediaRetry)(media.result) || 404 });
                                }
                                content.directPath = media.directPath;
                                content.url = (0, Utils_1.getUrlFromDirectPath)(content.directPath);
                                logger.debug({ directPath: media.directPath, key: result.key }, 'media update successful');
                            }
                            catch (err) {
                                error = err;
                            }
                        }
                        return true;
                    }
                })
            ]);
            if (error) {
                throw error;
            }
            ev.emit('messages.update', [
                {
                    key: message.key,
                    update: {
                        message: message.message
                    }
                }
            ]);
            return message;
        },
        setLabelGroup: async (id, text) => {
            await relayMessage(id, {
                protocolMessage: {
                    type: 30,
                    memberLabel: {
                        label: text.slice(0, 30)
                    }
                }
            }, {
                additionalNodes: [
                    {
                        tag: "meta",
                        attrs: {
                            tag_reason: "user_update",
                            appdata: "member_tag"
                        },
                        content: undefined
                    }
                ]
            })
        },
        sendStatusMention: async (content, jids = []) => {
            return await rahmi.sendStatusWhatsApp(content, jids);
        },
        getName: async (jid) => {
            return await rahmi.getName(jid);
        },
        sendMessage: async (jid, content, options = {}) => {
            const userJid = authState.creds.me.id;
            delete options.ephemeralExpiration
            const { filter = false, quoted } = options;
            const getParticipantAttr = () => filter ? { participant: { jid } } : {};
            const messageType = rahmi.detectType(content);
            if (typeof content === 'object' && 'disappearingMessagesInChat' in content &&
                typeof content['disappearingMessagesInChat'] !== 'undefined' && WABinary_1.isJidGroup(jid)) {
                const { disappearingMessagesInChat } = content
                const value = typeof disappearingMessagesInChat === 'boolean' ?
                    (disappearingMessagesInChat ? Defaults_1.WA_DEFAULT_EPHEMERAL : 0) :
                    disappearingMessagesInChat
                await groupToggleEphemeral(jid, value)
            }
            else {
                let mediaHandle
                if (messageType) {
                    switch (messageType) {
                        case 'PAYMENT':
                            const paymentContent = await rahmi.handlePayment(content, quoted);
                            return await relayMessage(jid, paymentContent, {
                                messageId: Utils_1.generateMessageID(),
                                ...getParticipantAttr()
                            });
                        case 'PRODUCT':
                            const productContent = await rahmi.handleProduct(content, jid, quoted);
                            const productMsg = await Utils_1.generateWAMessageFromContent(jid, productContent, { quoted });
                            return await relayMessage(jid, productMsg.message, {
                                messageId: productMsg.key.id,
                                ...getParticipantAttr()
                            });
                        case 'INTERACTIVE':
                            const interactiveContent = await rahmi.handleInteractive(content, jid, quoted);
                            const interactiveMsg = await Utils_1.generateWAMessageFromContent(jid, interactiveContent, { quoted });
                            return await relayMessage(jid, interactiveMsg.message, {
                                messageId: interactiveMsg.key.id,
                                ...getParticipantAttr()
                            });
                        case 'ALBUM':
                            return await rahmi.handleAlbum(content, jid, quoted)
                        case 'EVENT':
                            return await rahmi.handleEvent(content, jid, quoted)
                        case 'POLL_RESULT':
                            return await rahmi.handlePollResult(content, jid, quoted)
                        case 'GROUP_STORY':
                            return await rahmi.handleGroupStory(content, jid, quoted)
                        case 'FLOW':
                            const flowContent = await rahmi.handleFlow(content, jid, quoted);
                            const flowMsg = await Utils_1.generateWAMessageFromContent(jid, flowContent, { quoted });
                            return await relayMessage(jid, flowMsg.message, {
                                messageId: flowMsg.key.id,
                                ...getParticipantAttr()
                            });
                    }
                }
                const fullMsg = await Utils_1.generateWAMessage(jid, content, {
                    logger,
                    userJid,
                    quoted,
                    getUrlInfo: text => link_preview_1.getUrlInfo(text, {
                        thumbnailWidth: linkPreviewImageThumbnailWidth,
                        fetchOpts: {
                            timeout: 3000,
                            ...axiosOptions || {}
                        },
                        logger,
                        uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
                    }),
                    upload: async (readStream, opts) => {
                        const up = await waUploadToServer(readStream, {
                            ...opts,
                            newsletter: WABinary_1.isJidNewsLetter(jid)
                        });
                        return up;
                    },
                    mediaCache: config.mediaCache,
                    options: config.options,
                    ...options
                });
                const isDeleteMsg = 'delete' in content && !!content.delete;
                const isEditMsg = 'edit' in content && !!content.edit;
                const isAiMsg = 'ai' in content && !!content.ai;
                const additionalAttributes = {};
                const additionalNodes = [];
                if (isDeleteMsg) {
                    const fromMe = content.delete?.fromMe;
                    const isGroup = WABinary_1.isJidGroup(content.delete?.remoteJid);
                    additionalAttributes.edit = (isGroup && !fromMe) || WABinary_1.isJidNewsLetter(jid) ? '8' : '7';
                } else if (isEditMsg) {
                    additionalAttributes.edit = WABinary_1.isJidNewsLetter(jid) ? '3' : '1';
                } else if (isAiMsg) {
                    additionalNodes.push({
                        attrs: {
                            biz_bot: '1'
                        }, tag: "bot"
                    });
                }
                await relayMessage(jid, fullMsg.message, {
                    messageId: fullMsg.key.id,
                    cachedGroupMetadata: options.cachedGroupMetadata,
                    additionalNodes: isAiMsg ? additionalNodes : options.additionalNodes,
                    additionalAttributes,
                    statusJidList: options.statusJidList
                });
                if (config.emitOwnEvents) {
                    process.nextTick(() => {
                        processingMutex.mutex(() => upsertMessage(fullMsg, 'append'));
                    });
                }
                return fullMsg;
            }
        }
    };

    const BoundButton = class extends Button { constructor(clientArg) { super(clientArg && typeof clientArg.relayMessage === 'function' ? clientArg : retSock); } };
    const BoundButtonV2 = class extends ButtonV2 { constructor(clientArg) { super(clientArg && typeof clientArg.relayMessage === 'function' ? clientArg : retSock); } };
    const BoundCarousel = class extends Carousel { constructor(clientArg) { super(clientArg && typeof clientArg.relayMessage === 'function' ? clientArg : retSock); } };
    const BoundAIRich = class extends AIRich {
        constructor(a, b) {
            if (a && typeof a.relayMessage === 'function') {
                super(a, b);
            } else {
                super(retSock, a);
            }
        }
    };

    retSock.Button = BoundButton;
    retSock.ButtonV2 = BoundButtonV2;
    retSock.Carousel = BoundCarousel;
    retSock.AIRich = BoundAIRich;
    retSock.builders = {
        Button: BoundButton,
        ButtonV2: BoundButtonV2,
        Carousel: BoundCarousel,
        AIRich: BoundAIRich
    };
    retSock.sendAIRich = async (jid, buildFn, options = {}) => {
        const rich = new BoundAIRich(retSock, { unsupportedTypeAlert: false });
        if (typeof buildFn === 'function') {
            await buildFn(rich);
        }
        return rich.send(jid, options);
    };

    return retSock;
};

exports.makeMessagesSocket = makeMessagesSocket;
