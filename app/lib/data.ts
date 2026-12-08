import { sql } from "@vercel/postgres";
import { isBuildWithoutDatabase } from "@/app/lib/build-phase";
import {
    SQLEvent,
    ContactFormInput,
    SocietyRegisterFormData,
    UserRegisterFormData,
    SQLRegistrations,
    OrganiserAccountEditFormData,
    CompanyRegisterFormData,
    CompanyInformation,
    PastAttendee,
    PastEventSummary,
    EventOrganiserInfo,
    EventInvitation,
} from "./types";
import {
    convertSQLEventToEvent,
    formatDOB,
    selectUniversity,
    capitalize,
    convertSQLRegistrationsToRegistrations,
    capitalizeFirst,
    FallbackStatistics,
    properTitleCase,
} from "./utils";
import bcrypt from "bcrypt";
import { Tag } from "./types";

// needs organisation

export async function fetchWebsiteStats() {
    try {
        const stats = await sql`
        SELECT
            (SELECT COUNT(*) FROM events) AS total_events,
            (SELECT COUNT(DISTINCT university_attended) FROM user_information) AS total_universities,
            (SELECT COUNT(*) FROM users WHERE role = 'organiser') AS total_societies
    	`;
        return stats.rows[0];
    } catch (error) {
        // Graceful degradation: keep the homepage rendering with placeholder
        // figures if the stats query fails. Logged at error level so a genuine
        // database outage is visible in server logs rather than hidden.
        console.error("fetchWebsiteStats failed; returning fallback statistics:", error);
        return FallbackStatistics;
    }
}

export async function checkOwnershipOfEvent(userId: string, eventId: string) {
    try {
        // Check both primary organiser and co-host status
        const data = await sql`
            SELECT
                CASE
                    WHEN e.organiser_uid = ${userId} THEN true
                    WHEN EXISTS (
                        SELECT 1 FROM event_cohosts
                        WHERE event_id = e.id AND user_id = ${userId} AND status = 'accepted'
                    ) THEN true
                    ELSE false
                END as has_access
            FROM events e
            WHERE e.id = ${eventId}
        `;

        return data?.rows[0]?.has_access === true;
    } catch (error) {
        console.error("database function error:", error);
        throw new Error("Failed to verify ownership in database function");
    }
}

export async function fetchEvents() {
    try {
        const data = await sql<SQLEvent>`SELECT * FROM events`;
        return data.rows.map(convertSQLEventToEvent);
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch events data");
    }
}

export async function fetchAllUpcomingEvents(
    userSession?: { id?: string; verified_university?: string; role?: string } | null
) {
    try {
        let data;

        // Bypass visibility restrictions for organiser and company accounts
        if (userSession?.role === 'organiser' || userSession?.role === 'company') {
            // Show ALL events regardless of visibility level (but exclude link-only events)
            data = await sql<SQLEvent>`
                SELECT e.*, s.slug as organiser_slug
                FROM events e
                LEFT JOIN society_information s ON e.organiser_uid = s.user_id
                WHERE COALESCE(e.end_datetime, make_timestamp(e.year, e.month, e.day, 23, 59, 59)) >= NOW()
                AND (e.is_deleted IS NULL OR e.is_deleted = false)
                AND (e.is_hidden IS NULL OR e.is_hidden = false)
                AND (e.visibility_level != 'private' OR e.visibility_level IS NULL)
                ORDER BY COALESCE(e.start_datetime, make_timestamp(e.year, e.month, e.day,
                    EXTRACT(hour FROM e.start_time::time)::int,
                    EXTRACT(minute FROM e.start_time::time)::int, 0))
            `;
        } else if (!userSession) {
            // Not logged in - only show public events (exclude link-only)
            data = await sql<SQLEvent>`
                SELECT e.*, s.slug as organiser_slug
                FROM events e
                LEFT JOIN society_information s ON e.organiser_uid = s.user_id
                WHERE COALESCE(e.end_datetime, make_timestamp(e.year, e.month, e.day, 23, 59, 59)) >= NOW()
                AND (e.is_deleted IS NULL OR e.is_deleted = false)
                AND (e.is_hidden IS NULL OR e.is_hidden = false)
                AND (e.visibility_level = 'public' OR e.visibility_level IS NULL)
                AND (e.visibility_level != 'private' OR e.visibility_level IS NULL)
                ORDER BY COALESCE(e.start_datetime, make_timestamp(e.year, e.month, e.day,
                    EXTRACT(hour FROM e.start_time::time)::int,
                    EXTRACT(minute FROM e.start_time::time)::int, 0))
            `;
        } else if (userSession.verified_university) {
            // Logged in with verified university - can see all except restricted university events they're not part of (exclude link-only)
            data = await sql<SQLEvent>`
                SELECT e.*, s.slug as organiser_slug
                FROM events e
                LEFT JOIN society_information s ON e.organiser_uid = s.user_id
                WHERE COALESCE(e.end_datetime, make_timestamp(e.year, e.month, e.day, 23, 59, 59)) >= NOW()
                AND (e.is_deleted IS NULL OR e.is_deleted = false)
                AND (e.is_hidden IS NULL OR e.is_hidden = false)
                AND (e.visibility_level != 'private' OR e.visibility_level IS NULL)
                AND (
                    e.visibility_level = 'public'
                    OR e.visibility_level = 'students_only'
                    OR e.visibility_level = 'verified_students'
                    OR e.visibility_level IS NULL
                    OR (
                        e.visibility_level = 'university_exclusive'
                        AND ${userSession.verified_university} = ANY(e.allowed_universities)
                    )
                )
                ORDER BY COALESCE(e.start_datetime, make_timestamp(e.year, e.month, e.day,
                    EXTRACT(hour FROM e.start_time::time)::int,
                    EXTRACT(minute FROM e.start_time::time)::int, 0))
            `;
        } else {
            // Logged in but no verified university - can see public and students_only (exclude link-only)
            data = await sql<SQLEvent>`
                SELECT e.*, s.slug as organiser_slug
                FROM events e
                LEFT JOIN society_information s ON e.organiser_uid = s.user_id
                WHERE COALESCE(e.end_datetime, make_timestamp(e.year, e.month, e.day, 23, 59, 59)) >= NOW()
                AND (e.is_deleted IS NULL OR e.is_deleted = false)
                AND (e.is_hidden IS NULL OR e.is_hidden = false)
                AND (e.visibility_level != 'private' OR e.visibility_level IS NULL)
                AND (
                    e.visibility_level = 'public'
                    OR e.visibility_level = 'students_only'
                    OR e.visibility_level IS NULL
                )
                ORDER BY COALESCE(e.start_datetime, make_timestamp(e.year, e.month, e.day,
                    EXTRACT(hour FROM e.start_time::time)::int,
                    EXTRACT(minute FROM e.start_time::time)::int, 0))
            `;
        }

        // Fetch tickets for all events - OPTIMIZED: Single query instead of N+1
        const events = data.rows.map(convertSQLEventToEvent);

        if (events.length === 0) {
            return [];
        }

        // Get all event IDs
        const eventIds = events.map(e => e.id);

        // Fetch ALL tickets for ALL events in ONE query
        // IMPORTANT: Excludes cancelled registrations (is_cancelled = FALSE OR is_cancelled IS NULL)
        const ticketsResult = await sql`
            SELECT
                t.event_uuid,
                t.ticket_uuid,
                t.ticket_name,
                t.ticket_price,
                -- Calculate ACTUAL remaining tickets (excluding cancelled registrations)
                CASE
                    WHEN t.tickets_available IS NOT NULL THEN
                        GREATEST(0, t.tickets_available - COALESCE(
                            (SELECT SUM(quantity) FROM event_registrations
                             WHERE ticket_uuid = t.ticket_uuid
                             AND (is_cancelled = FALSE OR is_cancelled IS NULL)),
                            0
                        ))
                    ELSE NULL
                END as tickets_available
            FROM tickets t
            WHERE t.event_uuid = ANY(${eventIds as unknown as string})
            ORDER BY t.event_uuid, t.ticket_price::numeric ASC
        `;

        // Group tickets by event_uuid
        const ticketsByEvent = ticketsResult.rows.reduce((acc, ticket) => {
            if (!acc[ticket.event_uuid]) {
                acc[ticket.event_uuid] = [];
            }
            acc[ticket.event_uuid].push(ticket);
            return acc;
        }, {} as Record<string, typeof ticketsResult.rows>);

        // Add tickets to their respective events
        const eventsWithTickets = events.map(event => ({
            ...event,
            tickets: ticketsByEvent[event.id] || []
        }));

        return eventsWithTickets;
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch upcoming events");
    }
}

export interface PaginatedEventsResult {
    events: ReturnType<typeof convertSQLEventToEvent>[];
    total: number;
    hasMore: boolean;
}

/**
 * Fetch paginated upcoming events for the events page
 * This is used for the initial SSR load with pagination
 */
export async function fetchPaginatedUpcomingEvents(
    userSession?: { id?: string; verified_university?: string; role?: string } | null,
    limit: number = 30,
    offset: number = 0
): Promise<PaginatedEventsResult> {
    try {
        // Build visibility conditions based on user session
        let visibilityCondition = '';
        const params: (string | number)[] = [];

        if (userSession?.role === 'organiser' || userSession?.role === 'company') {
            visibilityCondition = `AND (e.visibility_level != 'private' OR e.visibility_level IS NULL)`;
        } else if (!userSession) {
            visibilityCondition = `AND (e.visibility_level = 'public' OR e.visibility_level IS NULL)`;
        } else if (userSession.verified_university) {
            visibilityCondition = `AND (
                e.visibility_level = 'public'
                OR e.visibility_level = 'students_only'
                OR e.visibility_level = 'verified_students'
                OR e.visibility_level IS NULL
                OR (
                    e.visibility_level = 'university_exclusive'
                    AND $1 = ANY(e.allowed_universities)
                )
            )`;
            params.push(userSession.verified_university);
        } else {
            visibilityCondition = `AND (
                e.visibility_level = 'public'
                OR e.visibility_level = 'students_only'
                OR e.visibility_level IS NULL
            )`;
        }

        // Get total count
        const countQuery = `
            SELECT COUNT(*)::integer as total
            FROM events e
            WHERE COALESCE(e.end_datetime, make_timestamp(e.year, e.month, e.day, 23, 59, 59)) >= NOW()
            AND (e.is_deleted IS NULL OR e.is_deleted = false)
            AND (e.is_hidden IS NULL OR e.is_hidden = false)
            ${visibilityCondition}
        `;
        const countResult = await sql.query(countQuery, params);
        const total = countResult.rows[0].total;

        // Get paginated events
        const limitParamIndex = params.length + 1;
        const offsetParamIndex = params.length + 2;
        const eventsQuery = `
            SELECT e.*, s.slug as organiser_slug, s.university_affiliation as organiser_university
            FROM events e
            LEFT JOIN society_information s ON e.organiser_uid = s.user_id
            WHERE COALESCE(e.end_datetime, make_timestamp(e.year, e.month, e.day, 23, 59, 59)) >= NOW()
            AND (e.is_deleted IS NULL OR e.is_deleted = false)
            AND (e.is_hidden IS NULL OR e.is_hidden = false)
            ${visibilityCondition}
            ORDER BY COALESCE(e.start_datetime, make_timestamp(e.year, e.month, e.day,
                EXTRACT(hour FROM e.start_time::time)::int,
                EXTRACT(minute FROM e.start_time::time)::int, 0)) ASC
            LIMIT $${limitParamIndex} OFFSET $${offsetParamIndex}
        `;

        const eventsResult = await sql.query(eventsQuery, [...params, limit, offset]);
        const events = eventsResult.rows.map((row: SQLEvent) => convertSQLEventToEvent(row));

        // Fetch tickets for all events
        if (events.length > 0) {
            const eventIds = events.map(e => e.id);
            // Use sql.query with parameterized array for type safety
            // IMPORTANT: Excludes cancelled registrations (is_cancelled = FALSE OR is_cancelled IS NULL)
            const ticketsResult = await sql.query(`
                SELECT
                    t.event_uuid,
                    t.ticket_uuid,
                    t.ticket_name,
                    t.ticket_price,
                    CASE
                        WHEN t.tickets_available IS NOT NULL THEN
                            GREATEST(0, t.tickets_available - COALESCE(
                                (SELECT SUM(quantity) FROM event_registrations
                                 WHERE ticket_uuid = t.ticket_uuid
                                 AND (is_cancelled = FALSE OR is_cancelled IS NULL)),
                                0
                            ))
                        ELSE NULL
                    END as tickets_available
                FROM tickets t
                WHERE t.event_uuid = ANY($1::uuid[])
                ORDER BY t.event_uuid, t.ticket_price::numeric ASC
            `, [eventIds]);

            const ticketsByEvent = ticketsResult.rows.reduce((acc, ticket) => {
                if (!acc[ticket.event_uuid]) {
                    acc[ticket.event_uuid] = [];
                }
                acc[ticket.event_uuid].push(ticket);
                return acc;
            }, {} as Record<string, typeof ticketsResult.rows>);

            events.forEach(event => {
                event.tickets = ticketsByEvent[event.id] || [];
            });
        }

        return {
            events,
            total,
            hasMore: offset + events.length < total,
        };
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch paginated events");
    }
}

export async function fetchUpcomingEvents(
    userSession?: { id?: string; verified_university?: string; role?: string } | null
) {
    if (isBuildWithoutDatabase()) return [];
    try {
        let data;

        // Bypass visibility restrictions for organiser and company accounts
        if (userSession?.role === 'organiser' || userSession?.role === 'company') {
            // Show ALL events regardless of visibility level
            data = await sql<SQLEvent>`
                SELECT * FROM events
                WHERE COALESCE(end_datetime, make_timestamp(year, month, day, 23, 59, 59)) >= NOW()
                AND (is_deleted IS NULL OR is_deleted = false)
                AND (is_hidden IS NULL OR is_hidden = false)
                ORDER BY COALESCE(start_datetime, make_timestamp(year, month, day,
                    EXTRACT(hour FROM start_time::time)::int,
                    EXTRACT(minute FROM start_time::time)::int, 0))
                LIMIT 6
            `;
        } else if (!userSession) {
            // Not logged in - only show public events
            data = await sql<SQLEvent>`
                SELECT * FROM events
                WHERE COALESCE(end_datetime, make_timestamp(year, month, day, 23, 59, 59)) >= NOW()
                AND (is_deleted IS NULL OR is_deleted = false)
                AND (is_hidden IS NULL OR is_hidden = false)
                AND (visibility_level = 'public' OR visibility_level IS NULL)
                ORDER BY COALESCE(start_datetime, make_timestamp(year, month, day,
                    EXTRACT(hour FROM start_time::time)::int,
                    EXTRACT(minute FROM start_time::time)::int, 0))
                LIMIT 6
            `;
        } else if (userSession.verified_university) {
            // Logged in with verified university - can see all except restricted university events they're not part of
            data = await sql<SQLEvent>`
                SELECT * FROM events
                WHERE COALESCE(end_datetime, make_timestamp(year, month, day, 23, 59, 59)) >= NOW()
                AND (is_deleted IS NULL OR is_deleted = false)
                AND (is_hidden IS NULL OR is_hidden = false)
                AND (
                    visibility_level = 'public'
                    OR visibility_level = 'students_only'
                    OR visibility_level = 'verified_students'
                    OR visibility_level IS NULL
                    OR (
                        visibility_level = 'university_exclusive'
                        AND ${userSession.verified_university} = ANY(allowed_universities)
                    )
                )
                ORDER BY COALESCE(start_datetime, make_timestamp(year, month, day,
                    EXTRACT(hour FROM start_time::time)::int,
                    EXTRACT(minute FROM start_time::time)::int, 0))
                LIMIT 6
            `;
        } else {
            // Logged in but no verified university - can see public and students_only
            data = await sql<SQLEvent>`
                SELECT * FROM events
                WHERE COALESCE(end_datetime, make_timestamp(year, month, day, 23, 59, 59)) >= NOW()
                AND (is_deleted IS NULL OR is_deleted = false)
                AND (is_hidden IS NULL OR is_hidden = false)
                AND (
                    visibility_level = 'public'
                    OR visibility_level = 'students_only'
                    OR visibility_level IS NULL
                )
                ORDER BY COALESCE(start_datetime, make_timestamp(year, month, day,
                    EXTRACT(hour FROM start_time::time)::int,
                    EXTRACT(minute FROM start_time::time)::int, 0))
                LIMIT 6
            `;
        }

        return data.rows.map(convertSQLEventToEvent);
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch upcoming events");
    }
}

export async function fetchUserEvents(organiser_uid: string, limit: number = 100, offset: number = 0, includeHidden: boolean = false, reverseOrder: boolean = false) {
    try {
        let events, countResult;

        if (includeHidden && reverseOrder) {
            // Include hidden events, newest first (for account page)
            events = await sql`
                SELECT * FROM events
                WHERE (organiser_uid = ${organiser_uid}
                    OR EXISTS (SELECT 1 FROM event_cohosts ec WHERE ec.event_id = events.id AND ec.user_id = ${organiser_uid} AND ec.status = 'accepted'))
                AND (is_deleted IS NULL OR is_deleted = false)
                ORDER BY COALESCE(end_datetime, start_datetime, make_timestamp(year, month, day,
                    EXTRACT(hour FROM start_time::time)::int,
                    EXTRACT(minute FROM start_time::time)::int, 0)) DESC
                LIMIT ${limit} OFFSET ${offset}
            `;

            countResult = await sql`
                SELECT COUNT(*) as total FROM events
                WHERE (organiser_uid = ${organiser_uid}
                    OR EXISTS (SELECT 1 FROM event_cohosts ec WHERE ec.event_id = events.id AND ec.user_id = ${organiser_uid} AND ec.status = 'accepted'))
                AND (is_deleted IS NULL OR is_deleted = false)
            `;
        } else if (includeHidden && !reverseOrder) {
            // Include hidden events, oldest first
            events = await sql`
                SELECT * FROM events
                WHERE (organiser_uid = ${organiser_uid}
                    OR EXISTS (SELECT 1 FROM event_cohosts ec WHERE ec.event_id = events.id AND ec.user_id = ${organiser_uid} AND ec.status = 'accepted'))
                AND (is_deleted IS NULL OR is_deleted = false)
                ORDER BY COALESCE(end_datetime, start_datetime, make_timestamp(year, month, day,
                    EXTRACT(hour FROM start_time::time)::int,
                    EXTRACT(minute FROM start_time::time)::int, 0)) ASC
                LIMIT ${limit} OFFSET ${offset}
            `;

            countResult = await sql`
                SELECT COUNT(*) as total FROM events
                WHERE (organiser_uid = ${organiser_uid}
                    OR EXISTS (SELECT 1 FROM event_cohosts ec WHERE ec.event_id = events.id AND ec.user_id = ${organiser_uid} AND ec.status = 'accepted'))
                AND (is_deleted IS NULL OR is_deleted = false)
            `;
        } else if (!includeHidden && reverseOrder) {
            // Exclude hidden events, newest first (for account page if needed)
            events = await sql`
                SELECT * FROM events
                WHERE (organiser_uid = ${organiser_uid}
                    OR EXISTS (SELECT 1 FROM event_cohosts ec WHERE ec.event_id = events.id AND ec.user_id = ${organiser_uid} AND ec.status = 'accepted'))
                AND (is_deleted IS NULL OR is_deleted = false)
                AND (is_hidden IS NULL OR is_hidden = false)
                ORDER BY COALESCE(end_datetime, start_datetime, make_timestamp(year, month, day,
                    EXTRACT(hour FROM start_time::time)::int,
                    EXTRACT(minute FROM start_time::time)::int, 0)) DESC
                LIMIT ${limit} OFFSET ${offset}
            `;

            countResult = await sql`
                SELECT COUNT(*) as total FROM events
                WHERE (organiser_uid = ${organiser_uid}
                    OR EXISTS (SELECT 1 FROM event_cohosts ec WHERE ec.event_id = events.id AND ec.user_id = ${organiser_uid} AND ec.status = 'accepted'))
                AND (is_deleted IS NULL OR is_deleted = false)
                AND (is_hidden IS NULL OR is_hidden = false)
            `;
        } else {
            // Exclude hidden events, newest first (for society pages)
            events = await sql`
                SELECT * FROM events
                WHERE (organiser_uid = ${organiser_uid}
                    OR EXISTS (SELECT 1 FROM event_cohosts ec WHERE ec.event_id = events.id AND ec.user_id = ${organiser_uid} AND ec.status = 'accepted'))
                AND (is_deleted IS NULL OR is_deleted = false)
                AND (is_hidden IS NULL OR is_hidden = false)
                ORDER BY COALESCE(end_datetime, start_datetime, make_timestamp(year, month, day,
                    EXTRACT(hour FROM start_time::time)::int,
                    EXTRACT(minute FROM start_time::time)::int, 0)) DESC
                LIMIT ${limit} OFFSET ${offset}
            `;

            countResult = await sql`
                SELECT COUNT(*) as total FROM events
                WHERE (organiser_uid = ${organiser_uid}
                    OR EXISTS (SELECT 1 FROM event_cohosts ec WHERE ec.event_id = events.id AND ec.user_id = ${organiser_uid} AND ec.status = 'accepted'))
                AND (is_deleted IS NULL OR is_deleted = false)
                AND (is_hidden IS NULL OR is_hidden = false)
            `;
        }

        const total = parseInt(countResult.rows[0].total);

        return {
            events: events.rows.map(convertSQLEventToEvent),
            pagination: {
                total,
                limit,
                offset,
                hasMore: offset + events.rows.length < total
            }
        };
    } catch (error) {
        console.error("Error fetching user events:", error);
        throw new Error("Unable to fetch user's events");
    }
}

export async function fetchEventById(id: string) {
    try {
        // Remove dashes from both the UUID and search string to ensure proper matching
        const searchString = id.replace(/-/g, '');
        const data = await sql<SQLEvent>`
			SELECT e.*, s.slug as organiser_slug, s.logo_url as society_logo_url
			FROM events e
			LEFT JOIN society_information s ON e.organiser_uid = s.user_id
			WHERE REPLACE(e.id::text, '-', '') LIKE '%' || ${searchString}
			AND (e.is_deleted IS NULL OR e.is_deleted = false);
		`;

        if (data.rows.length === 0) {
            return null;
        }

        return convertSQLEventToEvent(data.rows[0]);
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch event");
    }
}

export async function fetchHighlightedEvent(eventId: string) {
    try {
        // Homepage is public - only show public events regardless of login status
        const data = await sql<SQLEvent>`
            SELECT *
            FROM events
            WHERE id = ${eventId}
            AND (is_deleted IS NULL OR is_deleted = false)
            AND (is_hidden IS NULL OR is_hidden = false)
            AND (visibility_level = 'public' OR visibility_level IS NULL)
            AND COALESCE(end_datetime, make_timestamp(year, month, day, 23, 59, 59)) >= NOW()
        `;

        if (data.rows.length === 0) {
            return null;
        }

        return convertSQLEventToEvent(data.rows[0]);
    } catch (error) {
        console.error("Database error:", error);
        return null;
    }
}

export async function fetchSQLEventById(id: string) {
    try {
        // Remove dashes from both the UUID and search string to ensure proper matching
        const searchString = id.replace(/-/g, '');
        const data = await sql<SQLEvent>`
			SELECT *
			FROM events
			WHERE REPLACE(id::text, '-', '') LIKE '%' || ${searchString};
		`;
        return data.rows[0];
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch event");
    }
}

export async function fetchEventWithUserId(event_id: string, user_id: string) {
    try {
        const data = await sql<SQLEvent>`
			SELECT * FROM events
			WHERE organiser_uid = ${user_id} AND id = ${event_id}
			LIMIT 1
		`;
        // console.log("Data rows: ", data.rows);
        if (data.rows.length === 0) {
            return { success: false };
        } else {
            return {
                success: true,
                event: convertSQLEventToEvent(data.rows[0]),
            };
        }
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch event");
    }
}

// base 16 converted uuid is a truncated uuid
export async function fetchBase16ConvertedEventWithUserId(
    event_id: string,
    user_id: string,
) {
    try {
        // Remove dashes from search string to ensure proper matching
        const searchString = event_id.replace(/-/g, '');
        const data = await sql<SQLEvent>`
			SELECT * FROM events e
			WHERE REPLACE(e.id::text, '-', '') LIKE '%' || ${searchString}
			AND (
			    e.organiser_uid = ${user_id}
			    OR EXISTS (
			        SELECT 1 FROM event_cohosts
			        WHERE event_id = e.id AND user_id = ${user_id}
			        AND status = 'accepted'
			    )
			)
			LIMIT 1
		`;
        if (data.rows.length === 0) {
            return { success: false };
        } else {
            return {
                success: true,
                event: convertSQLEventToEvent(data.rows[0]),
            };
        }
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch event");
    }
}

export async function insertEvent(event: SQLEvent) {
    try {
        await sql`
		INSERT INTO events (title, description, organiser, organiser_uid, start_time, end_time, day, month, year, location_building, location_area, location_address, image_url, event_type, sign_up_link, for_externals, capacity, image_contain, send_signup_notifications)
		VALUES (${event.title}, ${event.description}, ${event.organiser}, ${event.organiser_uid}, ${event.start_time}, ${event.end_time}, ${event.day}, ${event.month}, ${event.year}, ${event.location_building}, ${event.location_area}, ${event.location_address}, ${event.image_url}, ${event.event_type}, ${event.sign_up_link ?? null}, ${event.for_externals ?? null}, ${event.capacity ?? null}, ${event.image_contain}, ${event.send_signup_notifications ?? true})
		`;
        return { success: true };
    } catch (error) {
        console.error("Error creating event:", error);
        return { success: false, error };
    }
}

export async function insertModernEvent(eventData: import('./types').SQLEventData) {
    try {
        // Extract legacy fields from new timestamp fields for backward compatibility
        const startDateTime = new Date(eventData.start_datetime);
        const endDateTime = new Date(eventData.end_datetime);

        const day = startDateTime.getDate();
        const month = startDateTime.getMonth() + 1; // getMonth() returns 0-11
        const year = startDateTime.getFullYear();
        const startTime = `${startDateTime.getHours().toString().padStart(2, '0')}:${startDateTime.getMinutes().toString().padStart(2, '0')}`;
        const endTime = `${endDateTime.getHours().toString().padStart(2, '0')}:${endDateTime.getMinutes().toString().padStart(2, '0')}`;

        const allowedUniversities = eventData.allowed_universities ?? [];
        const result = await sql`
            INSERT INTO events (
                title, description, organiser, organiser_uid,
                start_datetime, end_datetime, is_multi_day,
                day, month, year, start_time, end_time,
                location_building, location_area, location_address,
                image_url, image_contain, external_forward_email,
                capacity, sign_up_link, for_externals, event_type,
                send_signup_notifications, student_union,
                visibility_level, registration_level, allowed_universities,
                registration_cutoff_hours, external_registration_cutoff_hours
            )
            VALUES (
                ${eventData.title}, ${eventData.description}, ${eventData.organiser}, ${eventData.organiser_uid},
                ${eventData.start_datetime}::timestamptz, ${eventData.end_datetime}::timestamptz, ${eventData.is_multi_day},
                ${day}, ${month}, ${year}, ${startTime}, ${endTime},
                ${eventData.location_building}, ${eventData.location_area}, ${eventData.location_address},
                ${eventData.image_url}, ${eventData.image_contain}, ${eventData.external_forward_email ?? null},
                ${eventData.capacity ?? null}, ${eventData.sign_up_link ?? null}, ${eventData.for_externals ?? null}, ${eventData.event_type},
                ${eventData.send_signup_notifications}, ${eventData.student_union},
                ${eventData.visibility_level ?? 'public'}, ${eventData.registration_level ?? 'public'}, ${allowedUniversities as unknown as string},
                ${eventData.registration_cutoff_hours ?? null}, ${eventData.external_registration_cutoff_hours ?? null}
            )
            RETURNING *
        `;
        return { success: true, event: result.rows[0] };
    } catch (error) {
        console.error("Error creating modern event:", error);
        return { success: false, error: error.message || "Unknown database error" };
    }
}

export async function updateEvent(event: SQLEvent) {
    // console.log('SQL query for ', event.id)
    try {
        await sql`
			UPDATE events
			SET
				title = ${event.title},
				description = ${event.description},
				organiser = ${event.organiser},
				start_time = ${event.start_time},
				end_time = ${event.end_time},
				day = ${event.day},
				month = ${event.month},
				year = ${event.year},
				location_building = ${event.location_building},
				location_area = ${event.location_area},
				location_address = ${event.location_address},
				image_url = ${event.image_url},
				event_type = ${event.event_type},
				sign_up_link = ${event.sign_up_link ?? null},
				for_externals = ${event.for_externals ?? null},
				capacity = ${event.capacity ?? null},
				image_contain = ${event.image_contain},
				send_signup_notifications = ${event.send_signup_notifications ?? true}
			WHERE id = ${event.id}
		`;
        return { message: "succesfully updated database", status: 200 };
    } catch (error) {
        console.error("Error updating event:", error);
        return {
            message: "failed to update database with event",
            status: 500,
            error,
        };
    }
}

export async function deleteEvents(eventIds: string[]): Promise<void> {
    try {
        if (eventIds.length === 0) {
            throw new Error("No event IDs provided for deletion");
        }

        const jsonEventIds = eventIds.map((id) => ({ id }));

        // Use json_populate_recordset to delete the events by ID
        await sql.query(
            `DELETE FROM events
             WHERE id IN (SELECT id FROM json_populate_recordset(NULL::events, $1))`,
            [JSON.stringify(jsonEventIds)],
        );

        console.log(`Deleted ${eventIds.length} events.`);
    } catch (error) {
        console.error("Database error during deletion:", error);
        throw new Error("Failed to delete events");
    }
}

export async function insertContactForm(form: ContactFormInput) {
    try {
        await sql`
		INSERT INTO contact_forms (name, email, message)
		VALUES (${form.name}, ${form.email}, ${form.message})
		`;
        return { success: true };
    } catch (error) {
        console.error("Error adding contact form item:", error);
        return { success: false, error };
    }
}

export async function fetchAllContactForms() {
    try {
        const data = await sql<ContactFormInput>`SELECT * FROM contact_forms`;
        return data.rows;
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch contact form data");
    }
}

export async function fetchAccountInfo(id: string) {
    try {
        const data = await sql`
		SELECT logo_url, description, website, tags
		FROM society_information
		WHERE user_id = ${id} 
		LIMIT 1
		`;
        return data.rows[0];
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch account information from users table");
    }
}

export async function fetchAccountLogo(id: string) {
    try {
        const data = await sql`
		SELECT logo_url
		FROM society_information
		WHERE user_id = ${id}
		LIMIT 1
		`;
        return data.rows[0];
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch account logo from users table");
    }
}

/**
 * Fetch donation settings for a society by their user_id (organiser_uid)
 * Returns whether the society accepts donations
 */
export async function fetchSocietyDonationSettings(organiserUid: string): Promise<{ allow_donations: boolean }> {
    try {
        const data = await sql`
            SELECT allow_donations
            FROM society_information
            WHERE user_id = ${organiserUid}
            LIMIT 1
        `;

        if (data.rows.length === 0) {
            return { allow_donations: false };
        }

        return {
            allow_donations: data.rows[0].allow_donations ?? false
        };
    } catch (error) {
        console.error("Database error fetching donation settings:", error);
        return { allow_donations: false };
    }
}

/**
 * Update donation settings for a society
 */
export async function updateSocietyDonationSettings(
    userId: string,
    allowDonations: boolean
): Promise<{ success: boolean; error?: string }> {
    try {
        await sql`
            UPDATE society_information
            SET allow_donations = ${allowDonations}
            WHERE user_id = ${userId}
        `;
        return { success: true };
    } catch (error) {
        console.error("Database error updating donation settings:", error);
        return { success: false, error: "Failed to update donation settings" };
    }
}

export async function seedPredefinedTags(predefinedTags: Tag[]) {
    try {
        for (const tag of predefinedTags) {
            await sql`
			INSERT INTO tags (label, value)
			VALUES (${tag.label}, ${tag.value})
			ON CONFLICT (value) DO NOTHING
			`;
        }
        console.log("Tags seeded successfully!");
        return { success: true };
    } catch (error) {
        console.error("Error seeding tags:", error);
        throw new Error("Failed to seed tags");
    }
}

export async function fetchPredefinedTags() {
    try {
        // Assuming you have some database query function like `sql`
        const tags = await sql`
            SELECT value, label FROM tags;
        `;

        // Return the fetched tags in the format { value, label }
        return tags.rows.map((tag) => ({
            value: tag.value,
            label: tag.label,
        })) as Tag[];
    } catch (error) {
        console.error("Error fetching predefined tags:", error);
        throw new Error("Failed to fetch predefined tags");
    }
}

export async function updateDescription(id: string, newDescription: string) {
    try {
        await sql`
		UPDATE society_information
		SET description = ${newDescription}
		WHERE user_id = ${id} 
		`;
        return { success: true };
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to update description in users table");
    }
}

export async function updateAccountInfo(
    id: string,
    data: Partial<OrganiserAccountEditFormData>,
) {
    try {
        // Get current values first to merge with updates
        const current = await sql`
            SELECT logo_url, description, website, tags
            FROM society_information
            WHERE user_id = ${id}
        `;

        if (current.rows.length === 0) {
            throw new Error("Society information not found");
        }

        const currentData = current.rows[0];

        // Use provided values, otherwise keep current values
        const logoUrl = data.imageUrl !== undefined ? data.imageUrl : currentData.logo_url;
        const description = data.description !== undefined ? data.description : currentData.description;
        const website = data.website !== undefined ? data.website : currentData.website;

        let tags;
        if (data.tags !== undefined) {
            const formattedTags = `{${data.tags.join(",")}}`;
            tags = formattedTags;
        } else {
            // Keep current tags
            tags = currentData.tags ? `{${currentData.tags.join(",")}}` : "{}";
        }

        // Update all fields (this ensures no fields become null accidentally)
        await sql`
            UPDATE society_information
            SET
                logo_url = ${logoUrl},
                description = ${description},
                website = ${website},
                tags = ${tags}::integer[]
            WHERE user_id = ${id}
        `;

        return { success: true };
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to update account information in users table");
    }
}

export async function getOrganiser(id: string) {
    try {
        const data = await sql`
			SELECT u.id, u.name, society.description, society.website, society.tags, society.logo_url
			FROM users AS u
			JOIN society_information AS society ON society.user_id = u.id
			WHERE u.role = 'organiser' 
			AND u.id=${id}
			AND u.name != 'Just A Little Test Society'  -- Exclude the test society
		`;

        return data.rows || null;
    } catch (error) {
        console.error("Database error:", error);
        throw new Error(`Failed to get details for a specific organiser`);
    }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getOrganiserName(idOrSlug: string) {
    try {
        const isUUID = UUID_REGEX.test(idOrSlug);
        const data = isUUID
            ? await sql`
				SELECT name
				FROM users
				WHERE role = 'organiser'
				AND id = ${idOrSlug}
				AND name != 'Just A Little Test Society'
			`
            : await sql`
				SELECT u.name
				FROM users u
				JOIN society_information si ON si.user_id = u.id
				WHERE u.role = 'organiser'
				AND si.slug = ${idOrSlug}
				AND u.name != 'Just A Little Test Society'
			`;

        return data.rows[0] || null;
    } catch (error) {
        console.error("Database error:", error);
        throw new Error(`Failed to get details for a specific organiser`);
    }
}

export async function getOrganiserBySlug(slug: string) {
    try {
        const data = await sql`
			SELECT u.id, u.name, society.description, society.website, society.tags, society.logo_url, society.slug, society.allow_donations
			FROM users AS u
			JOIN society_information AS society ON society.user_id = u.id
			WHERE u.role = 'organiser'
			AND society.slug = ${slug}
			AND u.name != 'Just A Little Test Society'  -- Exclude the test society
		`;

        return data.rows[0] || null;
    } catch (error) {
        console.error("Database error:", error);
        throw new Error(`Failed to get organiser by slug: ${slug}`);
    }
}

export async function getSlugByOrganiserId(id: string) {
    try {
        const data = await sql`
			SELECT slug
			FROM society_information
			WHERE user_id = ${id}
		`;

        return data.rows[0] || null;
    } catch (error) {
        console.error("Database error:", error);
        throw new Error(`Failed to get slug for organiser: ${id}`);
    }
}

export async function checkSlugAvailability(slug: string, excludeUserId?: string) {
    try {
        let data;
        if (excludeUserId) {
            data = await sql`
				SELECT slug FROM society_information
				WHERE slug = ${slug} AND user_id != ${excludeUserId}
				LIMIT 1
			`;
        } else {
            data = await sql`
				SELECT slug FROM society_information
				WHERE slug = ${slug}
				LIMIT 1
			`;
        }

        return data.rows.length === 0; // true if available
    } catch (error) {
        console.error("Error checking slug availability:", error);
        return false;
    }
}

export async function getOrganiserCards(page: number, limit: number) {
    try {
        const offset: number = (page - 1) * limit;

        const data = await sql`
			SELECT u.id, u.name, society.description, society.website, society.tags, society.logo_url, society.slug
			FROM users as u
            JOIN society_information AS society ON society.user_id = u.id
			WHERE u.role = 'organiser'
			AND u.name != 'Just A Little Test Society'  -- Exclude the test society
			LIMIT ${limit} OFFSET ${offset}
		`;

        return data.rows;
    } catch (error) {
        console.error("Database error:", error);
        throw new Error(
            `Failed to get organiser card details for page ${page.toString()}, and limit ${limit.toString()}`,
        );
    }
}

export async function getAllOrganiserCards() {
    try {
        const data = await sql`
			SELECT u.id, u.name, society.description, society.website, society.tags, society.logo_url, society.slug
			FROM users as u
            JOIN society_information AS society ON society.user_id = u.id
			WHERE u.role = 'organiser'
			AND u.name != 'Just A Little Test Society'  -- Exclude the test society
		`;

        return data.rows;
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to get all organiser card details");
    }
}

// MARK: Insert 'users'
export async function insertUser(formData: UserRegisterFormData) {
    try {
        const hashedPassword = await bcrypt.hash(formData.password, 10);
        const username = `${capitalize(formData.firstname)} ${capitalize(formData.surname)}`;
        // Default to 'student' for student registration form
        const accountType = formData.accountType || 'student';

        const result = await sql`
			INSERT INTO users (name, email, password, account_type)
			VALUES (${username}, ${formData.email}, ${hashedPassword}, ${accountType})
			ON CONFLICT (email) DO NOTHING
			RETURNING id
		`;

        return { success: true, id: result.rows[0].id };
    } catch (error) {
        console.error("Error creating user:", error);
        return { success: false, error };
    }
}

export async function insertOtherUser(formData: Record<string, unknown>) {
    try {
        const hashedPassword = await bcrypt.hash(formData.password as string, 10);
        const username = `${capitalize(formData.firstname as string)} ${capitalize(formData.surname as string)}`;
        const accountType = formData.accountType === 'external' && formData.otherAccountType
            ? formData.otherAccountType
            : formData.accountType;

        const result = await sql`
			INSERT INTO users (name, email, password, account_type)
			VALUES (${username}, ${formData.email as string}, ${hashedPassword}, ${accountType as string})
			ON CONFLICT (email) DO NOTHING
			RETURNING id
		`;

        if (result.rows.length === 0) {
            return { success: false, error: "Email already exists" };
        }

        const userId = result.rows[0].id;

        // Insert minimal user_information (only user_id and optional self-reported university)
        // Note: verified_university in users table is set separately when they verify their .ac.uk email
        const university = formData.university
            ? selectUniversity(formData.university as string, formData.otherUniversity as string | undefined)
            : null;

        // Only insert into user_information if there's a university affiliation to store
        if (university) {
            await sql`
                INSERT INTO user_information (user_id, university_attended)
                VALUES (${userId}, ${university})
            `;
        } else {
            // Still insert a row with just user_id to maintain referential integrity
            await sql`
                INSERT INTO user_information (user_id)
                VALUES (${userId})
            `;
        }

        return { success: true, id: userId };
    } catch (error) {
        console.error("Error creating other user:", error);
        return { success: false, error };
    }
}

export async function insertUserInformation(
    formData: UserRegisterFormData,
    userId: string,
) {
    const formattedDOB = formatDOB(formData.dob); // Currently just leaves in yyyy-mm-dd form
    const university = selectUniversity(
        formData.university,
        formData.otherUniversity,
    ); // if 'other' selected, uses text input entry
    try {
        await sql`
			INSERT INTO user_information (user_id, gender, birthdate, referrer, university_attended, graduation_year, course, level_of_study, newsletter_subscribe)
        	VALUES (${userId}, ${formData.gender}, ${formattedDOB}, ${formData.referrer}, ${university}, ${formData.graduationYear}, ${formData.degreeCourse}, ${formData.levelOfStudy}, ${formData.isNewsletterSubscribed})
		`;
        return { success: true };
    } catch (error) {
        console.error("Error creating user_information:", error);
        return { success: false, error };
    }
}

export async function getUserUniversityById(user_id: string) {
    try {
        const data = await sql`
			SELECT COALESCE(
				(SELECT university_attended FROM user_information WHERE user_id = ${user_id}),
				(SELECT university_affiliation FROM society_information WHERE user_id = ${user_id})
			) AS university;
		`;
        const result = data.rows.map((it) => it as { university: string }); // we are certain this is a string
        // console.log(result)
        if (result.length === 0) {
            throw new Error(`The user with id ${user_id} does not exist`);
        } else if (result.length !== 1) {
            throw new Error(
                `multiple entries exist for user with id ${user_id}, it is likely the database is corrupted, contact the admin`,
            );
        }

        return { success: true, university: result[0].university };
    } catch (error) {
        console.log(
            `Error getting the university of user with id ${user_id}, ${error}`,
        );
        return { success: false, error };
    }
}

export async function insertOrganiserIntoUsers(
    formData: SocietyRegisterFormData,
) {
    try {
        const hashedPassword = await bcrypt.hash(formData.password, 10);
        const name = properTitleCase(formData.name);

        const result = await sql`
			INSERT INTO users (name, email, password, role)
			VALUES (${name}, ${formData.email}, ${hashedPassword}, ${"organiser"})
			ON CONFLICT (email) DO NOTHING
			RETURNING id
		`;

        return { success: true, id: result.rows[0].id };
    } catch (error) {
        console.error("Error creating organiser:", error);
        return { success: false, error };
    }
}

export async function insertOrganiserInformation(
    formData: SocietyRegisterFormData,
    userId: string,
) {
    try {
        const formattedTags = `{${formData.tags.join(",")}}`; // Format as an array string. Below, cast from string[] to text[]
        const university = selectUniversity(
            formData.university,
            formData.otherUniversity,
        ); // if 'other' selected, uses text input entry

        await sql`
			INSERT INTO society_information (user_id, slug, logo_url, description, website, tags, university_affiliation, additional_email, phone_number)
			VALUES (${userId}, ${formData.slug}, ${formData.imageUrl}, ${formData.description}, ${formData.website}, ${formattedTags}::integer[], ${university}, ${formData.additionalEmail}, ${formData.phoneNumber})
		`;
        return { success: true };
    } catch (error) {
        console.log("Error creating society_information", error);
        return { success: false, error };
    }
}

export async function getAllCompanyInformation() {
    try {
        const data = await sql`
			SELECT
					c.id,
					u.name AS company_name, 
					COALESCE(c.contact_email, u.email) AS contact_email,
					c.description,
					c.motivation,
					c.contact_name,
					c.website,
					COALESCE(c.logo_url, u.logo_url) AS logo_url
			FROM 
					users AS u 
			JOIN 
					company_information AS c ON u.id = c.user_id
			WHERE 
					u.role = 'company'
			AND u.name != 'TEST COMPANY';
		`;
        return data.rows.map((it) => it as CompanyInformation);
    } catch (error) {
        console.log("Database error:", error);
        throw new Error("Error fetching all company information");
    }
}

export async function insertCompany(formData: CompanyRegisterFormData) {
    try {
        const hashedPassword = await bcrypt.hash(formData.password, 10);
        const name = formData.companyName
            .split(" ")
            .map(capitalizeFirst)
            .join(" ");

        const result = await sql`
			INSERT INTO users (name, email, password, role)
			VALUES (${name}, ${formData.contactEmail}, ${hashedPassword}, ${"company"})
			ON CONFLICT (email) DO NOTHING
			RETURNING id
		`;
        return { success: true, id: result.rows[0].id };
    } catch (error) {
        console.error("Error creating user:", error);
        return { success: false, error };
    }
}

export async function insertCompanyInformation(
    formData: CompanyRegisterFormData,
    companyId: string,
) {
    try {
        const formattedMotivations = `{${formData.motivation.join(",")}}`;
        await sql`
			INSERT INTO company_information (user_id, contact_name, contact_email, description, website, logo_url, motivation)
        	VALUES (${companyId}, ${formData.contactName}, ${formData.contactEmail}, ${formData.description}, ${formData.website}, ${formData.imageUrl}, ${formattedMotivations})
		`;
        return { success: true };
    } catch (error) {
        console.error("Error creating company_information:", error);
        return { success: false, error };
    }
}

// /register/student: Fetches all organisers in order to identify referrers
export async function fetchOrganisers() {
    try {
        const data = await sql<{ name: string }>`
			SELECT name FROM users
			WHERE role = 'organiser' AND name != 'Just A Little Test Society'
		`;
        return data.rows.map((row) => row.name);
    } catch (error) {
        console.error("Database error:", error);
        throw new Error("Failed to fetch organisers");
    }
}

export async function updatePassword(email: string, password: string) {
    try {
        const hashedPassword = await bcrypt.hash(password, 10);
        await sql`
			UPDATE users
			SET 
				password = ${hashedPassword}
			WHERE email = ${email} --- Email is UNIQUE among users table
		`;
        return { success: true };
    } catch (error) {
        console.error("Error updating user password");
        return { success: false, error };
    }
}

export async function checkSocietyName(name: string) {
    try {
        const societyName = name.split(" ").map(capitalizeFirst).join(" ");
        const result = await sql`
			SELECT name FROM users
			WHERE name = ${societyName}
			LIMIT 1
		`;
        if (result.rows.length > 0) {
            return { success: true, nameTaken: true };
        } else {
            return { success: true, nameTaken: false };
        }
    } catch (error) {
        console.error("Error checking name:", error);
        return { success: false, error };
    }
}

export async function checkOrganisationName(name: string) {
    try {
        const organisationName = name.split(" ").map(capitalizeFirst).join(" ");
        const result = await sql`
			SELECT name FROM users
			WHERE name = ${organisationName} AND role = 'company'
			LIMIT 1
		`;
        if (result.rows.length > 0) {
            return { success: true, nameTaken: true };
        } else {
            return { success: true, nameTaken: false };
        }
    } catch (error) {
        console.error("Error checking name:", error);
        return { success: false, error };
    }
}

export async function checkEmail(email: string) {
    try {
        const result = await sql`
			SELECT id FROM users
			WHERE email = ${email} OR university_email = ${email}
			LIMIT 1
		`;
        if (result.rows.length > 0) {
            return { success: true, emailTaken: true };
        } else {
            return { success: true, emailTaken: false };
        }
    } catch (error) {
        console.error("Error checking email:", error);
        return { success: false, error };
    }
}

export async function getEmailFromId(idOrSlug: string) {
    try {
        const isUUID = UUID_REGEX.test(idOrSlug);
        const data = isUUID
            ? await sql`
				SELECT email
				FROM users
				WHERE role = 'organiser' AND id = ${idOrSlug}
				LIMIT 1
			`
            : await sql`
				SELECT u.email
				FROM users u
				JOIN society_information si ON si.user_id = u.id
				WHERE u.role = 'organiser' AND si.slug = ${idOrSlug}
				LIMIT 1
			`;

        return data.rows[0] || null;
    } catch (error) {
        console.error("Error checking email:", error);
        throw new Error("Failed to retrieve email for a specific organiser");
    }
}

export async function getEventOrganiserEmail(id: string) {
    try {
        const data = await sql`
			SELECT email
			FROM users
			WHERE id = ${id} --- get email for event organiser regardless of role
			LIMIT 1
		`;

        return data.rows[0] || null;
    } catch (error) {
        console.error("Error checking email:", error);
        throw new Error("Failed to retrieve email for event organiser");
    }
}

/**
 * Get the Stripe payment recipient for an event.
 * Looks up which co-host has receives_payments=TRUE.
 * Falls back to the primary organiser's organiser_uid.
 */
export async function getPaymentRecipient(eventId: string) {
    try {
        const result = await sql`
            SELECT ec.user_id, u.stripe_connect_account_id, u.stripe_charges_enabled, u.stripe_payouts_enabled
            FROM event_cohosts ec
            JOIN users u ON ec.user_id = u.id
            WHERE ec.event_id = ${eventId} AND ec.receives_payments = TRUE
            LIMIT 1
        `;

        if (result.rows.length > 0) {
            return result.rows[0];
        }

        // Fallback: use the primary organiser from events table
        const fallback = await sql`
            SELECT u.id as user_id, u.stripe_connect_account_id, u.stripe_charges_enabled, u.stripe_payouts_enabled
            FROM events e
            JOIN users u ON e.organiser_uid = u.id
            WHERE e.id = ${eventId}
            LIMIT 1
        `;

        return fallback.rows[0] || null;
    } catch (error) {
        console.error("Error getting payment recipient:", error);
        return null;
    }
}

/**
 * Get all co-hosts who should receive registration notification emails for an event.
 * Falls back to the primary organiser if no co-host rows exist.
 */
export async function getNotificationRecipients(eventId: string) {
    try {
        const result = await sql`
            SELECT u.email, u.name, ec.role
            FROM event_cohosts ec
            JOIN users u ON ec.user_id = u.id
            WHERE ec.event_id = ${eventId}
            AND ec.receives_registration_emails = TRUE
            AND ec.status = 'accepted'
        `;

        if (result.rows.length > 0) {
            return result.rows;
        }

        // Fallback: primary organiser from events table
        const fallback = await sql`
            SELECT u.email, u.name, 'primary' as role
            FROM events e
            JOIN users u ON e.organiser_uid = u.id
            WHERE e.id = ${eventId}
            LIMIT 1
        `;

        return fallback.rows;
    } catch (error) {
        console.error("Error getting notification recipients:", error);
        return [];
    }
}

/**
 * Get all co-hosts who should receive the 24h summary email for an event.
 * Falls back to the primary organiser if no co-host rows exist.
 */
export async function getSummaryRecipients(eventId: string) {
    try {
        const result = await sql`
            SELECT u.email, u.name, ec.role
            FROM event_cohosts ec
            JOIN users u ON ec.user_id = u.id
            WHERE ec.event_id = ${eventId}
            AND ec.receives_summary_emails = TRUE
            AND ec.status = 'accepted'
        `;

        if (result.rows.length > 0) {
            return result.rows;
        }

        // Fallback: primary organiser from events table
        const fallback = await sql`
            SELECT u.email, u.name, 'primary' as role
            FROM events e
            JOIN users u ON e.organiser_uid = u.id
            WHERE e.id = ${eventId}
            LIMIT 1
        `;

        return fallback.rows;
    } catch (error) {
        console.error("Error getting summary recipients:", error);
        return [];
    }
}

export async function checkIfRegistered(event_id: string, user_id: string) {
    try {
        const result = await sql`
			SELECT event_registration_uuid FROM event_registrations
			WHERE event_id = ${event_id} AND user_id = ${user_id}
			LIMIT 1
		`;
        return result.rows.length > 0;
    } catch (error) {
        console.error("Error checking registration status:", error);
        return false; // Assume unregistered
    }
}

export async function registerForEvent(
    user_id: string,
    user_email: string,
    user_name: string,
    event_id: string,
    external: boolean,
) {
    try {
        await sql`
		INSERT INTO event_registrations (event_id, user_id, name, email, external)
		VALUES (${event_id}, ${user_id}, ${user_name}, ${user_email}, ${external})
		`;
        return { success: true };
    } catch (error) {
        console.error("Error registering user for event:", error);
        return { success: false, registered: false };
    }
}

export async function getRegistrationsForEvent(event_id: string, includeCancelled: boolean = false) {
    try {
        let result;
        if (includeCancelled) {
            result = await sql<SQLRegistrations>`
                SELECT
                    er.event_registration_uuid,
                    er.user_id,
                    er.name,
                    er.email,
                    er.created_at,
                    er.external,
                    er.quantity,
                    t.ticket_name,
                    t.ticket_price,
                    er.payment_required,
                    er.payment_id,
                    er.payment_status,
                    er.is_cancelled,
                    er.cancelled_at
                FROM event_registrations er
                LEFT JOIN tickets t ON er.ticket_uuid = t.ticket_uuid
                WHERE er.event_id = ${event_id}
                ORDER BY er.created_at DESC
            `;
        } else {
            result = await sql<SQLRegistrations>`
                SELECT
                    er.event_registration_uuid,
                    er.user_id,
                    er.name,
                    er.email,
                    er.created_at,
                    er.external,
                    er.quantity,
                    t.ticket_name,
                    t.ticket_price,
                    er.payment_required,
                    er.payment_id,
                    er.payment_status,
                    er.is_cancelled,
                    er.cancelled_at
                FROM event_registrations er
                LEFT JOIN tickets t ON er.ticket_uuid = t.ticket_uuid
                WHERE er.event_id = ${event_id}
                    AND (er.is_cancelled = FALSE OR er.is_cancelled IS NULL)
                ORDER BY er.created_at DESC
            `;
        }
        const registrations = result.rows.map(
            convertSQLRegistrationsToRegistrations,
        );
        return { success: true, registrations: registrations };
    } catch (error) {
        console.error("Error fetching registrations:", error);
        return { success: false };
    }
}

export async function findUniqueForgottenPasswordEmails() {
    try {
        const result = await sql`
			SELECT DISTINCT email
			FROM contact_forms
			WHERE email != 'test@lsn.co.uk'
			AND message LIKE 'Forgotten Password request for email%';
		`;

        return result.rows;
    } catch (error) {
        console.error(
            "Error fetching unique forgotten password emails:",
            error,
        );
        return []; // Return empty array on error
    }
}

export async function cleanupForgottenPasswordEmails() {
    try {
        await sql`
			DELETE FROM contact_forms
			WHERE email != 'test@lsn.co.uk'
			AND message LIKE 'Forgotten Password request for email%';
		`;

        return { success: true };
    } catch (error) {
        console.error("Error cleaning up forgotten password emails:", error);
        return { success: false, error: error.message };
    }
}

export async function getAllThreads() {
    try {
        const data = await sql`
			SELECT 
			    id,
				title, 
				content,
				author_id,
				created_at AT TIME ZONE 'UTC' as created_at,
				updated_at AT TIME ZONE 'UTC' as updated_at,
				upvotes,
				downvotes
			FROM threads
			ORDER BY created_at DESC;
		`;
        return data.rows;
    } catch (error) {
        console.error("Error fetching all threads:", error);
        throw new Error("Failed to fetch threads");
    }
}

export async function getUserbyID(userId: string) {
    try {
        const data = await sql`
			SELECT id, name, email
			FROM users
			WHERE id = ${userId}
			LIMIT 1;
		`;
        return data.rows[0];
    } catch (error) {
        console.error("Error fetching user by ID:", error);
        throw new Error("Failed to fetch user by ID");
    }
}

export async function getTagsbyThreadId(threadId: string) {
    try {
        const data = await sql`
			SELECT ft.id, ft.name
			FROM thread_tags tt
			JOIN forum_tags ft ON tt.forum_tag_id = ft.id
			WHERE tt.thread_id = ${threadId}
			ORDER BY ft.name ASC;
		`;
        return data.rows;
    } catch (error) {
        console.error("Error fetching tags by thread ID:", error);
        throw new Error("Failed to fetch tags for thread");
    }
}

export async function addVotetoThread(
    threadId: string,
    userId: string,
    voteType: "upvote" | "downvote",
) {
    try {
        // First, check if the user has already voted on this thread
        const existingVote = await sql`
      SELECT vote_type FROM thread_votes 
      WHERE thread_id = ${threadId} AND user_id = ${userId}
    `;

        const hasExistingVote = existingVote.rows.length > 0;
        const existingVoteType = hasExistingVote
            ? existingVote.rows[0].vote_type
            : null;

        // Begin transaction
        await sql`BEGIN`;

        if (hasExistingVote) {
            if (existingVoteType === voteType) {
                // User is un-voting (clicking the same button again)

                // Decrement the vote count
                await sql`
		  UPDATE threads
		  SET upvotes = upvotes - 1
		  WHERE id = ${threadId}
		`;

                await sql`
          DELETE FROM thread_votes
          WHERE thread_id = ${threadId} AND user_id = ${userId}
        `;
            } else {
                // User is changing their vote
                await sql`
          UPDATE thread_votes
          SET vote_type = ${voteType}
          WHERE thread_id = ${threadId} AND user_id = ${userId}
        `;

                // Decrement old vote type and increment new vote type
                await sql`
          UPDATE threads
          SET 
            ${existingVoteType === "upvote" ? `upvotes = upvotes - 1` : `downvotes = downvotes - 1`},
            ${voteType === "upvote" ? `upvotes = upvotes + 1` : `downvotes = downvotes + 1`}
          WHERE id = ${threadId}
        `;
            }
        } else {
            // User is voting for the first time
            await sql`
        INSERT INTO thread_votes (thread_id, user_id, vote_type)
        VALUES (${threadId}, ${userId}, ${voteType})
      `;

            // Increment vote count
            await sql`
		UPDATE threads
		SET upvotes = upvotes + 1
		WHERE id = ${threadId}
	`;
        }

        // Commit transaction
        await sql`COMMIT`;

        return { success: true };
    } catch (error) {
        // Rollback on error
        await sql`ROLLBACK`;
        console.error("Error adding vote to thread:", error);
        return { success: false, error };
    }
}

export async function getReplyCountByThreadId(threadId: string) {
    try {
        const data = await sql`
			SELECT COUNT(*) AS reply_count
			FROM comments
			WHERE thread_id = ${threadId} AND parent_id IS NULL;
		`;
        return data.rows[0].reply_count;
    } catch (error) {
        console.error("Error fetching reply count by thread ID:", error);
        throw new Error("Failed to fetch reply count for thread");
    }
}

// Event visibility management functions
export async function hideEvent(eventId: string) {
    try {
        await sql`
            UPDATE events
            SET is_hidden = true
            WHERE id = ${eventId}
        `;
        return { success: true };
    } catch (error) {
        console.error("Error hiding event:", error);
        return { success: false, error };
    }
}

export async function unhideEvent(eventId: string) {
    try {
        await sql`
            UPDATE events
            SET is_hidden = false
            WHERE id = ${eventId}
        `;
        return { success: true };
    } catch (error) {
        console.error("Error unhiding event:", error);
        return { success: false, error };
    }
}

export async function toggleEventVisibility(eventId: string, isHidden: boolean) {
    try {
        await sql`
            UPDATE events
            SET is_hidden = ${isHidden}
            WHERE id = ${eventId}
        `;
        return { success: true };
    } catch (error) {
        console.error("Error toggling event visibility:", error);
        return { success: false, error };
    }
}

export async function softDeleteEvent(eventId: string) {
    try {
        await sql`
            UPDATE events
            SET is_deleted = true,
                deleted_at = NOW()
            WHERE id = ${eventId}
        `;
        return { success: true };
    } catch (error) {
        console.error("Error deleting event:", error);
        return { success: false, error };
    }
}

export async function getEventRegistrationStats(eventId: string) {
    try {
        const stats = await sql`
            SELECT
                COALESCE(SUM(quantity), 0)::integer as total,
                COALESCE(SUM(CASE WHEN external = false THEN quantity ELSE 0 END), 0)::integer as internal,
                COALESCE(SUM(CASE WHEN external = true THEN quantity ELSE 0 END), 0)::integer as external
            FROM event_registrations
            WHERE event_id = ${eventId}
            AND (is_cancelled = FALSE OR is_cancelled IS NULL)
        `;

        return {
            success: true,
            stats: {
                total: stats.rows[0].total || 0,
                internal: stats.rows[0].internal || 0,
                external: stats.rows[0].external || 0
            }
        };
    } catch (error) {
        console.error("Error fetching registration stats:", error);
        return { success: false, stats: { total: 0, internal: 0, external: 0 } };
    }
}

export async function deregisterFromEvent(event_id: string, user_id: string) {
    try {
        // Soft delete: mark as cancelled instead of hard deleting
        const result = await sql`
            UPDATE event_registrations
            SET is_cancelled = TRUE,
                cancelled_at = NOW()
            WHERE event_id = ${event_id}
              AND user_id = ${user_id}
              AND is_cancelled = FALSE
        `;

        if (result.rowCount === 0) {
            return { success: false, error: "Active registration not found" };
        }

        return { success: true, message: "Successfully deregistered from event" };
    } catch (error) {
        console.error("Error deregistering from event:", error);
        return { success: false, error: "Failed to deregister from event" };
    }
}

// MARK: Featured Events

/**
 * Fetch the currently active featured event for the homepage.
 * Returns the event with optional custom description if one is set.
 */
export async function fetchActiveFeaturedEvent(): Promise<{ event: ReturnType<typeof convertSQLEventToEvent>; customDescription: string | null } | null> {
    try {
        const result = await sql`
            SELECT
                fe.id as featured_id,
                fe.custom_description,
                fe.featured_start,
                fe.featured_end,
                e.*
            FROM featured_events fe
            JOIN events e ON fe.event_id = e.id
            WHERE fe.is_active = TRUE
              AND fe.featured_start <= NOW()
              AND (fe.featured_end IS NULL OR fe.featured_end > NOW())
              AND (e.is_deleted IS NULL OR e.is_deleted = false)
              AND (e.is_hidden IS NULL OR e.is_hidden = false)
              AND (e.visibility_level = 'public' OR e.visibility_level IS NULL)
              AND COALESCE(e.end_datetime, make_timestamp(e.year, e.month, e.day, 23, 59, 59)) >= NOW()
            ORDER BY fe.featured_start DESC
            LIMIT 1
        `;

        if (result.rows.length === 0) {
            return null;
        }

        const row = result.rows[0];
        const event = convertSQLEventToEvent(row as SQLEvent);

        return {
            event,
            customDescription: row.custom_description || null
        };
    } catch (error) {
        console.error("Error fetching active featured event:", error);
        return null;
    }
}

/**
 * Fetch the featured event configuration for admin (includes inactive and scheduled)
 */
export async function fetchFeaturedEventConfig() {
    try {
        const result = await sql`
            SELECT
                fe.id,
                fe.event_id,
                fe.custom_description,
                fe.featured_start,
                fe.featured_end,
                fe.is_active,
                fe.created_by,
                fe.created_at,
                fe.updated_at,
                e.title as event_title,
                e.organiser as event_organiser,
                e.start_datetime as event_start_datetime,
                e.image_url as event_image_url
            FROM featured_events fe
            JOIN events e ON fe.event_id = e.id
            WHERE fe.is_active = TRUE
            ORDER BY fe.created_at DESC
            LIMIT 1
        `;

        if (result.rows.length === 0) {
            return null;
        }

        return result.rows[0];
    } catch (error) {
        console.error("Error fetching featured event config:", error);
        return null;
    }
}

/**
 * Set or update the featured event. Deactivates any existing featured event first.
 */
export async function setFeaturedEvent(
    eventId: string,
    customDescription: string | null,
    featuredStart: string,
    featuredEnd: string | null,
    userId: string
) {
    try {
        // Deactivate all currently active featured events (except the one we're about to set)
        await sql`
            UPDATE featured_events
            SET is_active = FALSE, updated_at = NOW()
            WHERE is_active = TRUE AND event_id != ${eventId}
        `;

        // Upsert: Insert or update the featured event in a single atomic operation
        await sql`
            INSERT INTO featured_events (event_id, custom_description, featured_start, featured_end, is_active, created_by, updated_at)
            VALUES (
                ${eventId},
                ${customDescription},
                ${featuredStart}::timestamptz,
                ${featuredEnd ? featuredEnd : null}::timestamptz,
                TRUE,
                ${userId},
                NOW()
            )
            ON CONFLICT (event_id) DO UPDATE SET
                custom_description = EXCLUDED.custom_description,
                featured_start = EXCLUDED.featured_start,
                featured_end = EXCLUDED.featured_end,
                is_active = TRUE,
                created_by = EXCLUDED.created_by,
                updated_at = NOW()
        `;

        return { success: true };
    } catch (error) {
        console.error("Error setting featured event:", error);
        return { success: false, error };
    }
}

/**
 * Clear the featured event (deactivate without selecting a new one)
 */
export async function clearFeaturedEvent() {
    try {
        await sql`
            UPDATE featured_events
            SET is_active = FALSE, updated_at = NOW()
            WHERE is_active = TRUE
        `;
        return { success: true };
    } catch (error) {
        console.error("Error clearing featured event:", error);
        return { success: false, error };
    }
}

/**
 * Fetch upcoming public events for the featured event selector dropdown
 */
export async function fetchUpcomingPublicEvents() {
    try {
        const data = await sql<SQLEvent>`
            SELECT e.*, s.slug as organiser_slug
            FROM events e
            LEFT JOIN society_information s ON e.organiser_uid = s.user_id
            WHERE COALESCE(e.end_datetime, make_timestamp(e.year, e.month, e.day, 23, 59, 59)) >= NOW()
            AND (e.is_deleted IS NULL OR e.is_deleted = false)
            AND (e.is_hidden IS NULL OR e.is_hidden = false)
            AND (e.visibility_level = 'public' OR e.visibility_level IS NULL)
            ORDER BY COALESCE(e.start_datetime, make_timestamp(e.year, e.month, e.day, 0, 0, 0)) ASC
            LIMIT 50
        `;
        return data.rows.map(convertSQLEventToEvent);
    } catch (error) {
        console.error("Error fetching upcoming public events:", error);
        return [];
    }
}

// ============================================
// Event Invitations
// ============================================

/**
 * Fetches unique past attendees across all events organised or co-hosted by a user,
 * excluding people already invited to or registered for the target event.
 */
export async function getOrganiserPastAttendees(
    organiserUid: string,
    targetEventId: string
): Promise<{ contacts: PastAttendee[]; pastEvents: PastEventSummary[] }> {
    try {
        // Both queries share the same CTE shape but @vercel/postgres typed templates
        // require separate calls for different result types.
        // The contacts query pre-aggregates events_attended via a CTE instead of
        // a correlated subquery (was N+1, now a single GROUP BY scan).
        const contactsResult = await sql<PastAttendee>`
            WITH organiser_events AS (
                SELECT DISTINCT e.id, e.title, e.start_datetime
                FROM events e
                LEFT JOIN event_cohosts ec ON e.id = ec.event_id
                    AND ec.user_id = ${organiserUid}
                    AND ec.status = 'accepted'
                WHERE (e.organiser_uid = ${organiserUid} OR ec.user_id IS NOT NULL)
                  AND COALESCE(e.start_datetime, make_timestamp(e.year, e.month, e.day, 0, 0, 0)) < NOW()
                  AND e.id != ${targetEventId}::uuid
                  AND (e.is_deleted IS NULL OR e.is_deleted = false)
            ),
            email_event_counts AS (
                SELECT LOWER(er.email) AS email_lower, COUNT(DISTINCT er.event_id)::int AS events_attended
                FROM event_registrations er
                JOIN organiser_events oe ON er.event_id = oe.id
                WHERE (er.is_cancelled = false OR er.is_cancelled IS NULL)
                GROUP BY LOWER(er.email)
            )
            SELECT DISTINCT ON (LOWER(er.email))
                er.email,
                er.name,
                er.user_id,
                er.external,
                oe.id AS source_event_id,
                oe.title AS source_event_title,
                oe.start_datetime AS source_event_date,
                COALESCE(eec.events_attended, 0) AS events_attended
            FROM event_registrations er
            JOIN organiser_events oe ON er.event_id = oe.id
            LEFT JOIN email_event_counts eec ON LOWER(er.email) = eec.email_lower
            WHERE (er.is_cancelled = false OR er.is_cancelled IS NULL)
              AND LOWER(er.email) NOT IN (
                  SELECT LOWER(recipient_email)
                  FROM event_invitations
                  WHERE event_id = ${targetEventId}::uuid
              )
              AND LOWER(er.email) NOT IN (
                  SELECT LOWER(email)
                  FROM event_registrations
                  WHERE event_id = ${targetEventId}::uuid
                    AND (is_cancelled = false OR is_cancelled IS NULL)
              )
            ORDER BY LOWER(er.email), oe.start_datetime DESC
        `;

        // Past events summary for the sidebar — counts only invitable contacts
        // (excludes anyone already invited or registered for the target event)
        const eventsResult = await sql<PastEventSummary>`
            WITH organiser_events AS (
                SELECT DISTINCT e.id, e.title, e.start_datetime
                FROM events e
                LEFT JOIN event_cohosts ec ON e.id = ec.event_id
                    AND ec.user_id = ${organiserUid}
                    AND ec.status = 'accepted'
                WHERE (e.organiser_uid = ${organiserUid} OR ec.user_id IS NOT NULL)
                  AND COALESCE(e.start_datetime, make_timestamp(e.year, e.month, e.day, 0, 0, 0)) < NOW()
                  AND e.id != ${targetEventId}::uuid
                  AND (e.is_deleted IS NULL OR e.is_deleted = false)
            ),
            excluded_emails AS (
                SELECT LOWER(recipient_email) AS email FROM event_invitations
                WHERE event_id = ${targetEventId}::uuid
                UNION
                SELECT LOWER(email) FROM event_registrations
                WHERE event_id = ${targetEventId}::uuid
                  AND (is_cancelled = false OR is_cancelled IS NULL)
            )
            SELECT
                oe.id,
                oe.title,
                oe.start_datetime,
                COUNT(DISTINCT LOWER(er.email))::int AS attendee_count
            FROM organiser_events oe
            LEFT JOIN event_registrations er ON oe.id = er.event_id
                AND (er.is_cancelled = false OR er.is_cancelled IS NULL)
                AND LOWER(er.email) NOT IN (SELECT email FROM excluded_emails)
            GROUP BY oe.id, oe.title, oe.start_datetime
            ORDER BY oe.start_datetime DESC
        `;

        return {
            contacts: contactsResult.rows,
            pastEvents: eventsResult.rows,
        };
    } catch (error) {
        console.error("Error fetching organiser past attendees:", error);
        return { contacts: [], pastEvents: [] };
    }
}

/**
 * Fetches past attendees across ALL organisers (primary + co-hosts) of a target event.
 * Returns contacts and events tagged with which organiser they belong to,
 * plus the list of organisers for the UI to render grouped sections.
 */
export async function getCoHostPastAttendees(
    sessionUserId: string,
    targetEventId: string
): Promise<{
    contacts: PastAttendee[];
    pastEvents: PastEventSummary[];
    organisers: EventOrganiserInfo[];
}> {
    try {
        // Step 1: Find all organisers of the target event
        const organisersResult = await sql<{ user_id: string; name: string; role: string }>`
            SELECT e.organiser_uid AS user_id, e.organiser AS name, 'primary' AS role
            FROM events e WHERE e.id = ${targetEventId}::uuid
            UNION ALL
            SELECT ec.user_id,
                   COALESCE(
                       (SELECT e2.organiser FROM events e2 WHERE e2.organiser_uid = ec.user_id LIMIT 1),
                       'Unknown'
                   ) AS name,
                   ec.role
            FROM event_cohosts ec
            WHERE ec.event_id = ${targetEventId}::uuid
              AND ec.status = 'accepted'
              AND ec.user_id != (SELECT organiser_uid FROM events WHERE id = ${targetEventId}::uuid)
        `;

        const organisers: EventOrganiserInfo[] = organisersResult.rows.map(r => ({
            user_id: r.user_id,
            name: r.name,
            role: r.role as 'primary' | 'cohost',
            is_self: r.user_id === sessionUserId,
        }));

        if (organisers.length === 0) {
            return { contacts: [], pastEvents: [], organisers: [] };
        }

        const organiserIds = organisers.map(o => o.user_id);

        // Step 2: Fetch all past events for ALL organisers, tagged with owner
        // Uses sql.query() because @vercel/postgres tagged templates don't accept arrays
        const eventsQuery = `
            WITH all_organiser_events AS (
                SELECT DISTINCT ON (e.id)
                    e.id, e.title, e.start_datetime,
                    CASE
                        WHEN e.organiser_uid = ANY($1::uuid[]) THEN e.organiser_uid
                        ELSE ec.user_id
                    END AS organiser_id,
                    CASE
                        WHEN e.organiser_uid = ANY($1::uuid[]) THEN e.organiser
                        ELSE (SELECT e2.organiser FROM events e2 WHERE e2.organiser_uid = ec.user_id LIMIT 1)
                    END AS organiser_name
                FROM events e
                LEFT JOIN event_cohosts ec ON e.id = ec.event_id
                    AND ec.user_id = ANY($1::uuid[])
                    AND ec.status = 'accepted'
                WHERE (e.organiser_uid = ANY($1::uuid[]) OR ec.user_id IS NOT NULL)
                  AND COALESCE(e.start_datetime, make_timestamp(e.year, e.month, e.day, 0, 0, 0)) < NOW()
                  AND e.id != $2::uuid
                  AND (e.is_deleted IS NULL OR e.is_deleted = false)
                ORDER BY e.id, (e.organiser_uid = ANY($1::uuid[])) DESC
            ),
            excluded_emails AS (
                SELECT LOWER(recipient_email) AS email FROM event_invitations
                WHERE event_id = $2::uuid
                UNION
                SELECT LOWER(email) FROM event_registrations
                WHERE event_id = $2::uuid AND (is_cancelled = false OR is_cancelled IS NULL)
            )
            SELECT
                aoe.id,
                aoe.title,
                aoe.start_datetime,
                COUNT(DISTINCT LOWER(er.email))::int AS attendee_count,
                aoe.organiser_id,
                aoe.organiser_name
            FROM all_organiser_events aoe
            LEFT JOIN event_registrations er ON aoe.id = er.event_id
                AND (er.is_cancelled = false OR er.is_cancelled IS NULL)
                AND LOWER(er.email) NOT IN (SELECT email FROM excluded_emails)
            GROUP BY aoe.id, aoe.title, aoe.start_datetime, aoe.organiser_id, aoe.organiser_name
            ORDER BY aoe.start_datetime DESC
        `;

        const eventsResult = await sql.query(eventsQuery, [organiserIds, targetEventId]);

        // Step 3: Fetch deduplicated contacts across all organisers
        const contactsQuery = `
            WITH all_organiser_events AS (
                SELECT DISTINCT ON (e.id) e.id, e.title, e.start_datetime
                FROM events e
                LEFT JOIN event_cohosts ec ON e.id = ec.event_id
                    AND ec.user_id = ANY($1::uuid[])
                    AND ec.status = 'accepted'
                WHERE (e.organiser_uid = ANY($1::uuid[]) OR ec.user_id IS NOT NULL)
                  AND COALESCE(e.start_datetime, make_timestamp(e.year, e.month, e.day, 0, 0, 0)) < NOW()
                  AND e.id != $2::uuid
                  AND (e.is_deleted IS NULL OR e.is_deleted = false)
            ),
            email_event_counts AS (
                SELECT LOWER(er.email) AS email_lower, COUNT(DISTINCT er.event_id)::int AS events_attended
                FROM event_registrations er
                JOIN all_organiser_events oe ON er.event_id = oe.id
                WHERE (er.is_cancelled = false OR er.is_cancelled IS NULL)
                GROUP BY LOWER(er.email)
            )
            SELECT DISTINCT ON (LOWER(er.email))
                er.email,
                er.name,
                er.user_id,
                er.external,
                oe.id AS source_event_id,
                oe.title AS source_event_title,
                oe.start_datetime AS source_event_date,
                COALESCE(eec.events_attended, 0)::int AS events_attended
            FROM event_registrations er
            JOIN all_organiser_events oe ON er.event_id = oe.id
            LEFT JOIN email_event_counts eec ON LOWER(er.email) = eec.email_lower
            WHERE (er.is_cancelled = false OR er.is_cancelled IS NULL)
              AND LOWER(er.email) NOT IN (
                  SELECT LOWER(recipient_email) FROM event_invitations WHERE event_id = $2::uuid
              )
              AND LOWER(er.email) NOT IN (
                  SELECT LOWER(email) FROM event_registrations
                  WHERE event_id = $2::uuid AND (is_cancelled = false OR is_cancelled IS NULL)
              )
            ORDER BY LOWER(er.email), oe.start_datetime DESC
        `;

        const contactsResult = await sql.query(contactsQuery, [organiserIds, targetEventId]);

        return {
            contacts: contactsResult.rows as PastAttendee[],
            pastEvents: eventsResult.rows as PastEventSummary[],
            organisers,
        };
    } catch (error) {
        console.error("Error fetching co-host past attendees:", error);
        return { contacts: [], pastEvents: [], organisers: [] };
    }
}

/**
 * Inserts invitation rows for batch processing.
 * Uses ON CONFLICT to skip duplicates (same event + email).
 */
export async function insertEventInvitations(
    eventId: string,
    sentBy: string,
    recipients: Array<{
        email: string;
        name?: string | null;
        userId?: string | null;
        sourceEventId?: string | null;
    }>,
    customMessage?: string | null
): Promise<{ inserted: number; skipped: number }> {
    if (recipients.length === 0) return { inserted: 0, skipped: 0 };

    try {
        // Build bulk VALUES using UNNEST — single round-trip for any number of recipients
        const emails = recipients.map((r) => r.email);
        const names = recipients.map((r) => r.name || null);
        const userIds = recipients.map((r) => r.userId || null);
        const sourceEventIds = recipients.map((r) => r.sourceEventId || null);

        const result = await sql.query(
            `INSERT INTO event_invitations (
                event_id, sent_by, recipient_email, recipient_name,
                recipient_user_id, source_event_id, custom_message, status
            )
            SELECT
                $1::uuid,
                $2::uuid,
                UNNEST($3::text[]),
                UNNEST($4::text[]),
                UNNEST($5::uuid[]),
                UNNEST($6::uuid[]),
                $7,
                'pending'
            ON CONFLICT (event_id, recipient_email) DO NOTHING`,
            [eventId, sentBy, emails, names, userIds, sourceEventIds, customMessage || null]
        );

        const inserted = result.rowCount ?? 0;
        return { inserted, skipped: recipients.length - inserted };
    } catch (error) {
        console.error("Error bulk inserting invitations:", error);
        return { inserted: 0, skipped: recipients.length };
    }
}

/**
 * Fetches invitation status and progress for polling.
 */
export async function getEventInvitationStatus(
    eventId: string
): Promise<{
    totalRecipients: number;
    sentCount: number;
    statusBreakdown: Record<string, number>;
    startedAt: string | null;
    completedAt: string | null;
} | null> {
    try {
        const result = await sql`
            SELECT
                status,
                COUNT(*)::int AS count,
                MIN(sent_at) AS min_sent_at,
                MAX(sent_at) AS max_sent_at
            FROM event_invitations
            WHERE event_id = ${eventId}::uuid
            GROUP BY status
        `;

        if (result.rows.length === 0) return null;

        const breakdown: Record<string, number> = {};
        let total = 0;
        let sent = 0;
        let earliestSent: string | null = null;
        let latestSent: string | null = null;
        let hasPending = false;

        for (const row of result.rows) {
            breakdown[row.status] = row.count;
            total += row.count;
            if (row.status !== 'pending' && row.status !== 'queued') {
                sent += row.count;
            }
            if (row.status === 'pending' || row.status === 'queued') {
                hasPending = true;
            }
            if (row.min_sent_at && (!earliestSent || row.min_sent_at < earliestSent)) {
                earliestSent = row.min_sent_at;
            }
            if (row.max_sent_at && (!latestSent || row.max_sent_at > latestSent)) {
                latestSent = row.max_sent_at;
            }
        }

        return {
            totalRecipients: total,
            sentCount: sent,
            statusBreakdown: breakdown,
            startedAt: earliestSent,
            completedAt: hasPending ? null : latestSent,
        };
    } catch (error) {
        console.error("Error fetching invitation status:", error);
        return null;
    }
}

/**
 * Fetches individual invitation send details for the progress UI.
 */
export async function getEventInvitationSends(
    eventId: string,
    statusFilter?: string
): Promise<EventInvitation[]> {
    try {
        if (statusFilter) {
            const result = await sql<EventInvitation>`
                SELECT * FROM event_invitations
                WHERE event_id = ${eventId}::uuid AND status = ${statusFilter}
                ORDER BY created_at DESC
                LIMIT 200
            `;
            return result.rows;
        }

        const result = await sql<EventInvitation>`
            SELECT * FROM event_invitations
            WHERE event_id = ${eventId}::uuid
            ORDER BY created_at DESC
            LIMIT 200
        `;
        return result.rows;
    } catch (error) {
        console.error("Error fetching invitation sends:", error);
        return [];
    }
}

/**
 * Claims a batch of pending invitations for processing (atomic).
 */
export async function claimInvitationBatch(
    eventId: string,
    batchSize: number = 20
): Promise<EventInvitation[]> {
    try {
        const result = await sql<EventInvitation>`
            UPDATE event_invitations
            SET status = 'queued'
            WHERE id IN (
                SELECT id FROM event_invitations
                WHERE event_id = ${eventId}::uuid AND status = 'pending'
                ORDER BY created_at ASC
                LIMIT ${batchSize}
                FOR UPDATE SKIP LOCKED
            )
            RETURNING *
        `;
        return result.rows;
    } catch (error) {
        console.error("Error claiming invitation batch:", error);
        return [];
    }
}

/**
 * Puts claimed invitations back in the queue (for example when the daily email
 * budget ran out before they were sent, or a run of identical failures showed
 * the cause was the account and not the recipients, which also returns rows
 * that were already marked dropped).
 */
export async function resetInvitationsToPending(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    try {
        await sql.query(
            `UPDATE event_invitations
             SET status = 'pending', error_message = NULL
             WHERE id = ANY($1::uuid[]) AND status IN ('queued', 'dropped')`,
            [ids]
        );
    } catch (error) {
        console.error("Error resetting invitations to pending:", error);
    }
}

/**
 * Updates a single invitation's status after sending.
 */
export async function updateInvitationStatus(
    invitationId: string,
    status: string,
    sendgridMessageId?: string | null,
    errorMessage?: string | null
): Promise<void> {
    try {
        await sql`
            UPDATE event_invitations
            SET status = ${status},
                sendgrid_message_id = COALESCE(${sendgridMessageId || null}, sendgrid_message_id),
                error_message = ${errorMessage || null},
                sent_at = CASE WHEN ${status} = 'sent' THEN NOW() ELSE sent_at END
            WHERE id = ${invitationId}::uuid
        `;
    } catch (error) {
        console.error(`Error updating invitation ${invitationId}:`, error);
    }
}

/**
 * Batch-updates invitation statuses in a single query using UNNEST.
 * Handles 'sent' rows (sets sent_at = NOW()) and 'dropped' rows (stores error messages).
 */
export async function batchUpdateInvitationStatus(
    sentIds: string[],
    droppedIds: string[],
    droppedErrors: string[]
): Promise<void> {
    try {
        if (sentIds.length > 0) {
            await sql.query(
                `UPDATE event_invitations
                 SET status = 'sent', sent_at = NOW()
                 WHERE id = ANY($1::uuid[])`,
                [sentIds]
            );
        }
        if (droppedIds.length > 0) {
            await sql.query(
                `UPDATE event_invitations
                 SET status = 'dropped',
                     error_message = err.msg
                 FROM UNNEST($1::uuid[], $2::text[])
                     AS err(id, msg)
                 WHERE event_invitations.id = err.id`,
                [droppedIds, droppedErrors]
            );
        }
    } catch (error) {
        console.error("Error batch-updating invitation statuses:", error);
    }
}

/**
 * Resets invitations stuck in 'queued' state (e.g. from a timed-out processor).
 * Call at the start of processInvitations to recover from prior failures.
 */
export async function resetStuckQueuedInvitations(eventId: string): Promise<number> {
    try {
        const result = await sql`
            UPDATE event_invitations
            SET status = 'pending'
            WHERE event_id = ${eventId}::uuid
              AND status = 'queued'
        `;
        return result.rowCount ?? 0;
    } catch (error) {
        console.error("Error resetting stuck queued invitations:", error);
        return 0;
    }
}
