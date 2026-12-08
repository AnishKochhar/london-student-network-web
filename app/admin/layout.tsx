import { auth } from "@/auth";
import { redirect } from "next/navigation";
import AdminSidebar from "../components/admin/admin-sidebar";
import "../globals.css";

// auth() below reads request cookies, so these pages already render per request.
// Declaring it stops `next build` from trying to prerender them without a database.
export const dynamic = "force-dynamic";

export default async function AdminLayout({
    children,
}: {
    children: React.ReactNode;
}) {
    // Check authentication at layout level
    const session = await auth();

    if (!session) {
        redirect("/login?callbackUrl=/admin");
    }

    if (session.user?.role !== "admin") {
        redirect("/account");
    }

    return (
        <div className="flex h-screen bg-gradient-to-br from-[#0a0a0a] via-[#083157] to-[#064580] overflow-hidden">
            {/* Sidebar */}
            <AdminSidebar user={session.user} />

            {/* Main Content */}
            <main className="flex-1 overflow-y-auto min-h-0">
                {children}
            </main>
        </div>
    );
}
