/**
 * locationToken.js — narrowly-scoped token for BACKGROUND location sharing.
 *
 * Why a separate token (instead of the normal access token):
 *  • The access token lives 10 minutes; a background isolate that keeps sending
 *    location for 30–60 min while the app is closed would need to refresh it,
 *    and refreshing from two isolates races the refresh-token rotation (one of
 *    them gets a "reused refresh token" → the rep is logged out).
 *  • Least privilege: this token can ONLY post the location of ONE order by ONE
 *    rep. It is signed with a key DERIVED from the access secret, so the normal
 *    `verifyToken` middleware rejects it everywhere else.
 *  • It dies with the order: every use re-checks that the order is still active
 *    and still assigned to this rep (cached briefly), so a leaked token is
 *    useless once the order ends or is released/reassigned.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const DEFAULT_ACCESS_SECRET = '4ae0e005a85d9690e9d91b0f7415d966c3a463ed1e33b5c2d6412d9d09ef401a67f41f2bd980ce8d7b040141d8701b74e19cda45c6573c36f1f132bfd3bfa06f';
const ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET || DEFAULT_ACCESS_SECRET;

const LOCATION_SECRET = crypto
    .createHmac('sha256', ACCESS_SECRET)
    .update('mashawer:bg-location-scope:v1')
    .digest('hex');

const SCOPE = 'bg_location';
const TTL_SEC = Number(process.env.BG_LOCATION_TOKEN_TTL_SEC) || 12 * 60 * 60; // 12h

function issueLocationToken({ repId, orderMongoId }) {
    const token = jwt.sign(
        { sub: String(repId), oid: String(orderMongoId), scope: SCOPE },
        LOCATION_SECRET,
        { expiresIn: TTL_SEC, algorithm: 'HS256' }
    );
    return { token, expiresAt: Date.now() + TTL_SEC * 1000 };
}

/** @returns {{ repId: string, orderMongoId: string } | null} */
function verifyLocationToken(token) {
    if (!token || typeof token !== 'string') return null;
    try {
        const decoded = jwt.verify(token, LOCATION_SECRET, { algorithms: ['HS256'] });
        if (!decoded || decoded.scope !== SCOPE || !decoded.sub || !decoded.oid) return null;
        return { repId: String(decoded.sub), orderMongoId: String(decoded.oid) };
    } catch (_) {
        return null;
    }
}

module.exports = { issueLocationToken, verifyLocationToken };
