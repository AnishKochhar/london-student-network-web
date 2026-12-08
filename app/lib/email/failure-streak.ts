export const FAILURE_STREAK_LIMIT = 3;

// A send loop marks one row dropped per failure. When several rows in a row fail
// with the same error, the cause is almost certainly not the rows but the
// account or the provider, so the loop stops, holds the rest back, and the rows
// that tripped it go back to pending instead of staying dropped.
export function createFailureStreak(limit: number = FAILURE_STREAK_LIMIT) {
    let signature: string | null = null;
    let ids: string[] = [];

    return {
        // Returns the ids of the failed rows in the run once `limit` failures in
        // a row had the same error, otherwise null.
        recordFailure(message: string, id: string): string[] | null {
            const next = message.replace(/\S+@\S+/g, "<email>").trim();
            if (next === signature) {
                ids.push(id);
            } else {
                signature = next;
                ids = [id];
            }
            return ids.length >= limit ? [...ids] : null;
        },
        recordSuccess() {
            signature = null;
            ids = [];
        },
    };
}
