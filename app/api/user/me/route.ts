import { NextRequest, NextResponse } from "next/server";
import { verifySession, SESSION_COOKIE } from "@/lib/session";
import { findUserById } from "@/lib/userStore";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.json({ user: null });
  const session = await verifySession(token);
  if (!session) return NextResponse.json({ user: null });

  const user = findUserById(session.sub);
  if (!user) return NextResponse.json({ user: null });

  return NextResponse.json({
    user: {
      id: user.id, name: user.name, email: user.email, role: user.role, modules: user.modules,
      linkAccess: user.linkAccess, linkActions: user.linkActions,
      ticketsPuedeSupervisar: user.ticketsPuedeSupervisar,
      retirosPuedeSupervisar: user.retirosPuedeSupervisar,
      atencionPuedeSupervisar: user.atencionPuedeSupervisar,
    },
  });
}
