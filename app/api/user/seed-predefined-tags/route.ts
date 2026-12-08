import { auth } from "@/auth";
import { seedPredefinedTags } from "@/app/lib/data";
import { NextResponse } from "next/server";

export async function POST(req: Request) {
    const session = await auth();
    if (!session?.user || session.user.role !== "admin") {
        return NextResponse.json(
            { success: false, error: "Unauthorized - Admin access required" },
            { status: 401 },
        );
    }

    const predefinedTags = await req.json();
    const response = await seedPredefinedTags(predefinedTags);
    return NextResponse.json(response);
}
