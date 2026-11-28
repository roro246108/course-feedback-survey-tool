// Private S3 storage used by AnalyticsReportingLambda for
//   reports/<reportId>.csv                          generated CSV reports
//   feedback-events/survey-<surveyId>/<eventId>.json processed FeedbackSubmitted events
//
// Environment:
//   REPORTS_BUCKET_NAME    private bucket (required for reports and events)
//   AWS_ENDPOINT_URL       set only for Floci (the SDK reads it automatically)
//   S3_FORCE_PATH_STYLE    "true" for Floci (no virtual-hosted bucket DNS)
//   S3_PUBLIC_ENDPOINT     Floci only: origin the BROWSER uses for presigned
//                          URLs (http://localhost:4566); inside the Lambda
//                          container the API endpoint is http://floci:4566
//   REPORT_URL_TTL_SECONDS presigned URL lifetime (default 300, max 3600)
//
// Objects are never public; downloads use short-lived presigned GET URLs.

class StorageError extends Error {
    constructor(message, code, cause) {
        super(message);
        this.name = 'StorageError';
        this.code = code;
        this.awsErrorName = cause && cause.name;
    }
}

const DEFAULT_URL_TTL_SECONDS = 300;

const createReportStorage = ({
    env = process.env,
    sdk = null,
    presigner = null,
} = {}) => {
    let clients = null;

    const bucket = () => {
        const name = env.REPORTS_BUCKET_NAME;
        if (typeof name !== 'string' || !name.trim()) {
            throw new StorageError('Report storage is not configured.', 'REPORTS_BUCKET_NOT_CONFIGURED');
        }
        return name.trim();
    };

    const getClients = () => {
        if (!clients) {
            const s3 = sdk || require('@aws-sdk/client-s3');
            const forcePathStyle = env.S3_FORCE_PATH_STYLE === 'true';
            const api = new s3.S3Client({ forcePathStyle });
            const signer = env.S3_PUBLIC_ENDPOINT
                ? new s3.S3Client({ forcePathStyle, endpoint: env.S3_PUBLIC_ENDPOINT })
                : api;
            clients = { s3, api, signer };
        }
        return clients;
    };

    const ttlSeconds = () => {
        const parsed = Number(env.REPORT_URL_TTL_SECONDS);
        return Number.isInteger(parsed) && parsed > 0 && parsed <= 3600 ? parsed : DEFAULT_URL_TTL_SECONDS;
    };

    const send = async (command, code) => {
        try {
            return await getClients().api.send(command);
        } catch (error) {
            if (error && (error.name === 'PreconditionFailed' || error.$metadata?.httpStatusCode === 412)) {
                throw new StorageError('Object already exists.', 'ALREADY_EXISTS', error);
            }
            if (error && (error.name === 'NotFound' || error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404)) {
                throw new StorageError('Object not found.', 'NOT_FOUND', error);
            }
            throw new StorageError('Report storage request failed.', code, error);
        }
    };

    // Create-only write: fails with ALREADY_EXISTS instead of overwriting.
    const putIfAbsent = async (key, body, contentType, metadata = {}) => {
        const { s3 } = getClients();
        await send(new s3.PutObjectCommand({
            Bucket: bucket(),
            Key: key,
            Body: body,
            ContentType: contentType,
            Metadata: metadata,
            IfNoneMatch: '*',
            ServerSideEncryption: env.AWS_ENDPOINT_URL ? undefined : 'AES256',
        }), 'STORAGE_WRITE_FAILED');
    };

    const head = async (key) => {
        const { s3 } = getClients();
        const result = await send(new s3.HeadObjectCommand({ Bucket: bucket(), Key: key }), 'STORAGE_READ_FAILED');
        return { metadata: result.Metadata || {}, contentLength: result.ContentLength, lastModified: result.LastModified };
    };

    const getText = async (key) => {
        const { s3 } = getClients();
        const result = await send(new s3.GetObjectCommand({ Bucket: bucket(), Key: key }), 'STORAGE_READ_FAILED');
        return result.Body.transformToString('utf8');
    };

    const listKeys = async (prefix) => {
        const { s3 } = getClients();
        const keys = [];
        let token;
        do {
            const page = await send(new s3.ListObjectsV2Command({
                Bucket: bucket(),
                Prefix: prefix,
                ContinuationToken: token,
            }), 'STORAGE_LIST_FAILED');
            for (const item of page.Contents || []) keys.push(item.Key);
            token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token);
        return keys;
    };

    const presignDownload = async (key, fileName) => {
        const { s3, signer } = getClients();
        const getSignedUrl = presigner || require('@aws-sdk/s3-request-presigner').getSignedUrl;
        const expiresIn = ttlSeconds();
        try {
            const url = await getSignedUrl(
                signer,
                new s3.GetObjectCommand({
                    Bucket: bucket(),
                    Key: key,
                    ResponseContentDisposition: `attachment; filename="${fileName}"`,
                    ResponseContentType: 'text/csv; charset=utf-8',
                }),
                { expiresIn }
            );
            return { url, expiresInSeconds: expiresIn };
        } catch (error) {
            throw new StorageError('Could not create a download link.', 'PRESIGN_FAILED', error);
        }
    };

    return { putIfAbsent, head, getText, listKeys, presignDownload };
};

let defaultStorage = null;
const getReportStorage = () => {
    if (!defaultStorage) defaultStorage = createReportStorage();
    return defaultStorage;
};

module.exports = {
    StorageError,
    createReportStorage,
    getReportStorage,
    __testing: { reset: () => { defaultStorage = null; } },
};
