const { verifyAccessToken } = require("../../authentication/services/tokenService");

function createAuthenticateToken({
  db,
  sessionStore,
  userStore,
} = {}) {
  return async function authenticateToken(req, res, next) {
    try {
      const authorizationHeader = req.headers.authorization;

      if (
        typeof authorizationHeader !== "string" ||
        !authorizationHeader.startsWith("Bearer ")
      ) {
        return res.status(401).json({
          success: false,
          message: "Authentication required.",
        });
      }

      const accessToken = authorizationHeader.slice(7).trim();

      if (!accessToken) {
        return res.status(401).json({
          success: false,
          message: "Authentication required.",
        });
      }

      let payload;

      try {
        payload = verifyAccessToken(accessToken);
      } catch {
        return res.status(401).json({
          success: false,
          message: "Invalid or expired access token.",
        });
      }

      if (
        !payload ||
        typeof payload !== "object" ||
        typeof payload.sub !== "string" ||
        !/^[1-9]\d*$/.test(payload.sub) ||
        typeof payload.sid !== "string" ||
        !payload.sid.trim()
      ) {
        return res.status(401).json({
          success: false,
          message: "Invalid access token.",
        });
      }

      const userId = Number(payload.sub);
      const sessionId = payload.sid;

      if (!Number.isSafeInteger(userId)) {
        return res.status(401).json({
          success: false,
          message: "Invalid access token.",
        });
      }

      const currentSessionStore =
        sessionStore ||
        require("../../authentication/models/sessionModel");

      const session = db
        ? await currentSessionStore.findActiveSession(sessionId, userId, db)
        : await currentSessionStore.findActiveSession(sessionId, userId);

      if (!session) {
        return res.status(401).json({
          success: false,
          message: "Your session is no longer active. Please log in again.",
        });
      }

      const currentUserStore =
        userStore ||
        require("../../authentication/models/authModel");

      const user = db
        ? await currentUserStore.findUserById(userId, db)
        : await currentUserStore.findUserById(userId);

      if (
        !user ||
        user.account_status !== "Active" ||
        !user.email_verified
      ) {
        return res.status(403).json({
          success: false,
          message: user?.account_status === "Inactive"
            ? "Your account has been deactivated. Contact an administrator."
            : "Your account is not active or verified.",
        });
      }

      req.user = {
        userId: user.user_id,
        role: user.role,
        sessionId: session.session_id,
      };

      if (user.full_name !== undefined) {
        req.user.fullName = user.full_name;
      }

      if (user.email !== undefined) {
        req.user.email = user.email;
      }

      return next();
    } catch (error) {
      return next(error);
    }
  };
}

const authenticateToken = createAuthenticateToken();

module.exports = authenticateToken;
module.exports.createAuthenticateToken = createAuthenticateToken;