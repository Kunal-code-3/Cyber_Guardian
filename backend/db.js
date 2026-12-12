const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const path = require('path');
const fs = require('fs');

const userSchema = new mongoose.Schema({
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    password_hash: { type: String, required: true }
});

const User = mongoose.model('User', userSchema);

const sqliteDbPath = path.join(__dirname, 'login.db');
const jsonDbPath = path.join(__dirname, 'users.json');

let activeBackend = null; // 'mongodb' | 'sqlite' | 'json'
let sqliteDb = null;
let initPromise = null;
let lastMongoError = null;

function initLocalFallback() {
    try {
        const { DatabaseSync } = require('node:sqlite');
        sqliteDb = new DatabaseSync(sqliteDbPath);
        sqliteDb.exec(`
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                email TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL
            )
        `);
        activeBackend = 'sqlite';
        console.log('✅ SQLite fallback database initialized (login.db)');
        return;
    } catch (sqliteErr) {
        console.warn('⚠️ node:sqlite unavailable, using JSON file fallback:', sqliteErr.message);
    }

    if (!fs.existsSync(jsonDbPath)) {
        fs.writeFileSync(jsonDbPath, JSON.stringify([], null, 2), 'utf8');
    }
    activeBackend = 'json';
    console.log('✅ Local JSON fallback storage initialized (users.json)');
}

function readJsonUsers() {
    try {
        const raw = fs.readFileSync(jsonDbPath, 'utf8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function writeJsonUsers(users) {
    fs.writeFileSync(jsonDbPath, JSON.stringify(users, null, 2), 'utf8');
}

async function initDb() {
    if (activeBackend) return activeBackend;
    if (initPromise) return initPromise;

    initPromise = (async () => {
        const mongoUri = process.env.MONGO_URI;
        if (!mongoUri) {
            lastMongoError = 'MONGO_URI is not set in environment variables';
            console.warn(`⚠️ ${lastMongoError} — using local fallback storage.`);
            initLocalFallback();
            return activeBackend;
        }

        try {
            await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });
            activeBackend = 'mongodb';
            lastMongoError = null;
            console.log('✅ MongoDB database connected successfully');
            return activeBackend;
        } catch (err) {
            lastMongoError = err.message;
            console.error('❌ MongoDB connection error:', err.message);
            console.warn('⚠️ Falling back to local storage so authentication remains available.');
            initLocalFallback();
            return activeBackend;
        }
    })();

    try {
        return await initPromise;
    } finally {
        initPromise = null;
    }
}

function getDbStatus() {
    return {
        backend: activeBackend || 'initializing',
        mongoConnected: mongoose.connection.readyState === 1,
        lastMongoError
    };
}

async function createUser(name, email, password) {
    await initDb();
    const normalizedEmail = String(email).trim().toLowerCase();
    const cleanName = String(name).trim();
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);

    if (activeBackend === 'mongodb' && mongoose.connection.readyState === 1) {
        const newUser = new User({
            name: cleanName,
            email: normalizedEmail,
            password_hash: passwordHash
        });
        const savedUser = await newUser.save();
        return savedUser._id.toString();
    }

    if (activeBackend === 'sqlite' && sqliteDb) {
        const stmt = sqliteDb.prepare(
            'INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)'
        );
        const result = stmt.run(cleanName, normalizedEmail, passwordHash);
        return String(result.lastInsertRowid);
    }

    const users = readJsonUsers();
    if (users.some(u => String(u.email).toLowerCase() === normalizedEmail)) {
        const err = new Error('An account with this email already exists.');
        err.code = 'DUPLICATE_EMAIL';
        throw err;
    }
    const id = users.length > 0 ? String(Math.max(...users.map(u => Number(u.id) || 0)) + 1) : '1';
    users.push({ id, name: cleanName, email: normalizedEmail, password_hash: passwordHash });
    writeJsonUsers(users);
    return id;
}

async function getUserByEmail(email) {
    await initDb();
    const trimmedEmail = String(email).trim();
    const normalizedEmail = trimmedEmail.toLowerCase();

    if (activeBackend === 'mongodb' && mongoose.connection.readyState === 1) {
        const user = await User.findOne({
            email: { $in: [trimmedEmail, normalizedEmail] }
        }).lean();
        if (user) {
            user.id = user._id.toString(); // Map _id to id for backwards compatibility
        }
        return user;
    }

    if (activeBackend === 'sqlite' && sqliteDb) {
        const row = sqliteDb
            .prepare('SELECT id, name, email, password_hash FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1')
            .get(normalizedEmail);
        if (!row) return null;
        return {
            id: String(row.id),
            name: row.name,
            email: row.email,
            password_hash: row.password_hash
        };
    }

    const users = readJsonUsers();
    return users.find(u => String(u.email).toLowerCase() === normalizedEmail) || null;
}

async function comparePassword(password, hash) {
    return await bcrypt.compare(password, hash);
}

module.exports = {
    initDb,
    getDbStatus,
    createUser,
    getUserByEmail,
    comparePassword
};
