async function findActiveSession(sessionId, userId, db) {
    const result = await db.query(
        `
            SELECT session_id, user_id, expires_at
            FROM user_sessions
            WHERE session_id = $1
              AND user_id = $2
              AND revoked_at IS NULL
              AND expires_at > CURRENT_TIMESTAMP
            LIMIT 1
        `,
        [sessionId, userId]
    );

    return result.rows[0] || null;
}

async function findUserById(userId, db) {
    const result = await db.query(
        `
            SELECT user_id, role, account_status, email_verified
            FROM users
            WHERE user_id = $1
            LIMIT 1
        `,
        [userId]
    );

    return result.rows[0] || null;
}

module.exports = {
    findActiveSession,
    findUserById,
};
