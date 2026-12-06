/** Environment variables that can point the app at a real Postgres database. */
export const DB_ENV_VARS = [
    "POSTGRES_URL",
    "POSTGRES_URL_NON_POOLING",
    "POSTGRES_URL_NO_SSL",
    "POSTGRES_PRISMA_URL",
    "DATABASE_URL",
    "DATABASE_URL_UNPOOLED",
] as const;
