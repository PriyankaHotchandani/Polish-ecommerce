import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/utils/supabase/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

async function verifyAdmin() {
    const supabase = await createClient()
    const {
        data: { user },
        error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
        return { supabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
    }

    const { data: currentUser, error: userError } = await supabase
        .from('users')
        .select('role')
        .eq('id', user.id)
        .maybeSingle()

    if (userError) {
        return {
            supabase,
            error: NextResponse.json({ error: `Failed to verify admin role: ${userError.message}` }, { status: 500 }),
        }
    }

    if (currentUser?.role !== 'admin') {
        return { supabase, error: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
    }

    return { supabase, error: null }
}

export async function POST(request: NextRequest) {
    const { error } = await verifyAdmin()

    if (error) {
        return error
    }

    const secret = process.env.INVENTORY_SYNC_SECRET || process.env.CRON_SECRET
    if (!secret) {
        return NextResponse.json({ error: 'Missing inventory sync secret' }, { status: 500 })
    }

    // Default to the fast inventory-only update; allow an explicit full run
    // (?mode=full) to discover and insert brand-new catalogue products.
    const requestedMode = (request.nextUrl.searchParams.get('mode') || 'inventory').toLowerCase()
    const mode = requestedMode === 'full' ? 'full' : 'inventory'

    const syncUrl = new URL(`/api/sync/inventory?mode=${mode}`, request.url)
    const response = await fetch(syncUrl, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${secret}`,
            'Content-Type': 'application/json',
        },
    })

    const payload = await response.json().catch(() => null)

    if (!response.ok) {
        return NextResponse.json(
            {
                error: payload?.error || 'Inventory sync failed',
                details: payload,
            },
            { status: response.status }
        )
    }

    const message = mode === 'full'
        ? `Catalogue sync completed. ${payload?.newProductsInserted ?? 0} new product(s) added${
            payload?.deferredNewProducts ? `, ${payload.deferredNewProducts} deferred to the next run` : ''
          }.`
        : `Inventory sync completed. ${payload?.updatedRows ?? 0} products updated.`

    return NextResponse.json({
        ok: true,
        synced: true,
        mode,
        message,
        details: payload,
    })
}