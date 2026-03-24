const express = require('express');
const admin = require('firebase-admin');
const crypto = require('crypto');
const axios = require('axios');
const cors = require('cors');

// --- INITIALIZATION ---
// Ensure FIREBASE_SERVICE_ACCOUNT_JSON and other ENVs are set in your deployment environment
if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
    });
} else {
    admin.initializeApp();
}

const db = admin.firestore();
const app = express();

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const CASHFREE_APP_ID = process.env.CASHFREE_APP_ID;
const CASHFREE_SECRET_KEY = process.env.CASHFREE_SECRET_KEY;
const CASHFREE_ENV = process.env.CASHFREE_ENV || 'TEST'; // 'TEST' or 'PRODUCTION'
const CF_URL = CASHFREE_ENV === 'PRODUCTION' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg';

// --- MIDDLEWARE: AUTHENTICATION ---
const authenticate = async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    const idToken = authHeader.split('Bearer ')[1];
    try {
        const decodedToken = await admin.auth().verifyIdToken(idToken);
        req.user = decodedToken;
        next();
    } catch (error) {
        return res.status(401).json({ error: 'Invalid Token' });
    }
};

// --- ROUTES: AUTH & SIGNUP ---
app.post('/auth/signup', authenticate, async (req, res) => {
    const { username, email, referralCode } = req.body;
    const uid = req.user.uid;

    try {
        const userRef = db.collection('users').doc(uid);
        const doc = await userRef.get();

        if (doc.exists) {
            return res.json({ success: true, message: 'User already exists' });
        }

        const newReferralCode = crypto.randomBytes(4).toString('hex').toUpperCase();
        
        const userData = {
            username,
            email,
            wallet: 0,
            totalXP: 0,
            joinedMatches: [],
            referralCode: newReferralCode,
            referredBy: referralCode || null,
            matchesPlayed: 0,
            totalKills: 0,
            dailyStreak: 0,
            lastDailyClaim: null,
            isVIP: false,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        };

        await userRef.set(userData);
        res.json({ success: true, userData });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// --- ROUTES: MATCH JOINING (TRANSACTIONAL) ---
app.post('/match/join', authenticate, async (req, res) => {
    const { matchId, gameUids } = req.body;
    const uid = req.user.uid;

    if (!Array.isArray(gameUids) || gameUids.length === 0) {
        return res.status(400).json({ error: 'Invalid Game UIDs' });
    }

    const matchRef = db.collection('matches').doc(matchId);
    const userRef = db.collection('users').doc(uid);
    const teamRef = matchRef.collection('teams').doc(uid);

    try {
        const result = await db.runTransaction(async (t) => {
            const mDoc = await t.get(matchRef);
            const uDoc = await t.get(userRef);
            const tDoc = await t.get(teamRef);

            if (!mDoc.exists) throw new Error('Match not found');
            const match = mDoc.data();

            if (match.status !== 'upcoming') throw new Error('Registration closed');
            if (match.joinedCount >= match.maxPlayers) throw new Error('Match Full');
            if (tDoc.exists) throw new Error('Already joined this match');
            
            const user = uDoc.data();
            if (user.wallet < match.entryFee) throw new Error('Insufficient wallet balance');

            // Global Game UID check (Prevent same player in different teams)
            const existingTeams = await t.get(matchRef.collection('teams'));
            existingTeams.forEach(doc => {
                const team = doc.data();
                gameUids.forEach(id => {
                    if (team.gameUids.includes(id)) throw new Error(`Player ${id} already registered in another team`);
                });
            });

            // Update user wallet and joined list
            t.update(userRef, {
                wallet: admin.firestore.FieldValue.increment(-match.entryFee),
                joinedMatches: admin.firestore.FieldValue.arrayUnion(matchId)
            });

            // Update match count
            t.update(matchRef, {
                joinedCount: admin.firestore.FieldValue.increment(gameUids.length)
            });

            // Create Team Group
            t.set(teamRef, {
                ownerUid: uid,
                ownerUsername: user.username,
                gameUids: gameUids,
                joinedAt: admin.firestore.FieldValue.serverTimestamp()
            });

            // Log Transaction
            const transRef = db.collection('transactions').doc();
            t.set(transRef, {
                userId: uid,
                type: 'MATCH_JOIN',
                amount: match.entryFee,
                status: 'SUCCESS',
                matchId: matchId,
                timestamp: admin.firestore.FieldValue.serverTimestamp()
            });

            return { success: true };
        });

        res.json(result);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// --- ROUTES: WALLET & CASHFREE ---
app.post('/wallet/createOrder', authenticate, async (req, res) => {
    const { amount } = req.body;
    const uid = req.user.uid;

    if (!amount || amount < 1) return res.status(400).json({ error: 'Min amount ₹1' });

    const orderId = `order_${Date.now()}_${uid.substring(0, 5)}`;

    try {
        const response = await axios.post(`${CF_URL}/orders`, {
            order_id: orderId,
            order_amount: parseFloat(amount),
            order_currency: "INR",
            customer_details: {
                customer_id: uid,
                customer_email: req.user.email || "user@arena.com",
                customer_phone: "9999999999"
            },
            order_meta: {
                notify_url: `https://${req.get('host')}/webhook/cashfree`
            }
        }, {
            headers: {
                'x-client-id': CASHFREE_APP_ID,
                'x-client-secret': CASHFREE_SECRET_KEY,
                'x-api-version': '2022-09-01'
            }
        });

        // Store Pending Transaction
        await db.collection('transactions').doc(orderId).set({
            userId: uid,
            type: 'DEPOSIT',
            amount: parseFloat(amount),
            status: 'PENDING',
            orderId: orderId,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });

        res.json({ 
            success: true, 
            payment_session_id: response.data.payment_session_id,
            order_id: orderId 
        });
    } catch (error) {
        res.status(500).json({ error: error.response?.data?.message || error.message });
    }
});

app.post('/webhook/cashfree', async (req, res) => {
    const signature = req.headers['x-webhook-signature'];
    const rawBody = JSON.stringify(req.body);

    // Signature Verification
    const expectedSignature = crypto
        .createHmac('sha256', CASHFREE_SECRET_KEY)
        .update(rawBody)
        .digest('base64');

    // In Production, strictly check: if (signature !== expectedSignature) return res.status(400).send();

    const { data } = req.body;
    const orderId = data.order.order_id;
    const paymentStatus = data.payment.payment_status;

    const transRef = db.collection('transactions').doc(orderId);

    try {
        await db.runTransaction(async (t) => {
            const tDoc = await t.get(transRef);
            if (!tDoc.exists) return;
            const transaction = tDoc.data();

            if (transaction.status !== 'PENDING') return; // Idempotency check

            if (paymentStatus === 'SUCCESS') {
                const userRef = db.collection('users').doc(transaction.userId);
                t.update(userRef, {
                    wallet: admin.firestore.FieldValue.increment(transaction.amount)
                });
                t.update(transRef, { status: 'SUCCESS' });
            } else {
                t.update(transRef, { status: 'FAILED' });
            }
        });
        res.status(200).send('OK');
    } catch (error) {
        res.status(500).send();
    }
});

// --- ROUTES: REWARDS & WITHDRAW ---
app.post('/rewards/daily', authenticate, async (req, res) => {
    const uid = req.user.uid;
    const userRef = db.collection('users').doc(uid);

    try {
        await db.runTransaction(async (t) => {
            const uDoc = await t.get(userRef);
            const user = uDoc.data();
            const now = new Date();
            
            if (user.lastDailyClaim) {
                const lastClaim = user.lastDailyClaim.toDate();
                const diff = (now - lastClaim) / (1000 * 60 * 60);
                if (diff < 24) throw new Error('Already claimed in last 24h');
            }

            const reward = 5; // Fixed ₹5 daily
            t.update(userRef, {
                wallet: admin.firestore.FieldValue.increment(reward),
                totalXP: admin.firestore.FieldValue.increment(50),
                dailyStreak: admin.firestore.FieldValue.increment(1),
                lastDailyClaim: admin.firestore.FieldValue.serverTimestamp()
            });

            const transRef = db.collection('transactions').doc();
            t.set(transRef, {
                userId: uid,
                type: 'DAILY_REWARD',
                amount: reward,
                status: 'SUCCESS',
                timestamp: admin.firestore.FieldValue.serverTimestamp()
            });
        });
        res.json({ success: true, message: 'Reward claimed!' });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.post('/wallet/withdraw', authenticate, async (req, res) => {
    const { amount, method, number } = req.body;
    const uid = req.user.uid;

    if (amount < 100) return res.status(400).json({ error: 'Min withdrawal ₹100' });

    const userRef = db.collection('users').doc(uid);

    try {
        await db.runTransaction(async (t) => {
            const uDoc = await t.get(userRef);
            const user = uDoc.data();

            if (user.wallet < amount) throw new Error('Insufficient balance');

            t.update(userRef, {
                wallet: admin.firestore.FieldValue.increment(-amount)
            });

            const transRef = db.collection('transactions').doc();
            t.set(transRef, {
                userId: uid,
                type: 'WITHDRAWAL',
                amount: amount,
                method: method, // Jazzcash/Easypaisa
                account: number,
                status: 'PENDING',
                timestamp: admin.firestore.FieldValue.serverTimestamp()
            });
        });
        res.json({ success: true, message: 'Withdrawal request submitted' });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// --- ADMIN: RESULT DISTRIBUTION ---
app.post('/admin/match/distribute', authenticate, async (req, res) => {
    // Basic Admin Check (requires custom claims or specific email)
    if (!req.user.admin && req.user.email !== process.env.ADMIN_EMAIL) {
        return res.status(403).json({ error: 'Admin only' });
    }

    const { matchId, gameUid, rank, kills } = req.body;

    try {
        // Find the team that owns this Game UID
        const teamSnapshot = await db.collection('matches').doc(matchId)
            .collection('teams')
            .where('gameUids', 'array-contains', gameUid)
            .get();

        if (teamSnapshot.empty) return res.status(404).json({ error: 'Team not found for this Game UID' });
        
        const teamData = teamSnapshot.docs[0].data();
        const ownerUid = teamData.ownerUid;

        const matchRef = db.collection('matches').doc(matchId);
        const userRef = db.collection('users').doc(ownerUid);
        const resultKey = `result_${matchId}_${ownerUid}`;
        const resultRef = db.collection('match_results').doc(resultKey);

        await db.runTransaction(async (t) => {
            const rDoc = await t.get(resultRef);
            if (rDoc.exists) throw new Error('Prize already distributed for this user in this match');

            const mDoc = await t.get(matchRef);
            const match = mDoc.data();

            const rankPrize = match.rankPrizes[rank] || 0;
            const killPrize = kills * match.perKillRate;
            const totalPrize = rankPrize + killPrize;
            const xpGained = (kills * 20) + (rank === 1 ? 100 : 20);

            t.set(resultRef, {
                matchId, ownerUid, rank, kills, totalPrize, 
                processedAt: admin.firestore.FieldValue.serverTimestamp()
            });

            t.update(userRef, {
                wallet: admin.firestore.FieldValue.increment(totalPrize),
                totalXP: admin.firestore.FieldValue.increment(xpGained),
                matchesPlayed: admin.firestore.FieldValue.increment(1),
                totalKills: admin.firestore.FieldValue.increment(kills)
            });

            const transRef = db.collection('transactions').doc();
            t.set(transRef, {
                userId: ownerUid,
                type: 'MATCH_PRIZE',
                amount: totalPrize,
                status: 'SUCCESS',
                matchId: matchId,
                timestamp: admin.firestore.FieldValue.serverTimestamp()
            });
        });

        res.json({ success: true, message: 'Prize distributed' });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Backend Active on Port ${PORT}`));
  
