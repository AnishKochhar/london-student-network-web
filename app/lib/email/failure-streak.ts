export const FAILURE_STREAK_LIMIT = 3;

// A send loop marks one row dropped per failure. When several rows in a row fail
// with the same error, the cause is almost certainly not the rows but the
// account or the provider, so the loop stops and holds the rest back.
export function createFailureStreak(limit: number = FAILURE_STREAK_LIMIT) {
    let signature: string | null = null;
    let count = 0;

    return {
        // Returns true once `limit` failures in a row had the same error.
        recordFailure(message: string): boolean {
            const next = message.replace(/\S+@\S+/g, "<email>").trim();
            if (next === signature) {
                count++;
            } else {
                signature = next;
                count = 1;
            }
            return count >= limit;
        },
        recordSuccess() {
            signature = null;
            count = 0;
        },
    };
}
