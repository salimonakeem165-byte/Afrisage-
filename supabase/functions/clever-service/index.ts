import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const respond = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
    const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
    const PAYSTACK_SECRET = Deno.env.get("PAYSTACK_SECRET_KEY")!;

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return respond({ error: "Please sign in." }, 401);

    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: userData, error: authError } =
      await userClient.auth.getUser();

    if (authError || !userData.user) {
      return respond({ error: "Invalid login session." }, 401);
    }

    const user = userData.user;
    const admin = createClient(SUPABASE_URL, SERVICE_KEY);

    const body = await req.json();
    const { action, book_id, chapter_id, reference } = body;

    if (action === "initialize") {
      if (!book_id) return respond({ error: "Book ID is required." }, 400);

      const { data: book, error: bookError } = await admin
        .from("books")
        .select("id,title,price_kobo,status")
        .eq("id", book_id)
        .single();

      if (bookError || !book) {
        return respond({ error: "Book not found." }, 404);
      }

      let amount = Number(book.price_kobo || 0);
      let purchaseType = "book";

      if (chapter_id) {
        purchaseType = "chapter";

        const { data: chapter, error: chapterError } = await admin
          .from("chapters")
          .select("id,chapter_number,chapter_title,price_kobo,book_id")
          .eq("id", chapter_id)
          .eq("book_id", book_id)
          .single();

        if (chapterError || !chapter) {
          return respond({ error: "Chapter not found." }, 404);
        }

        amount = Number(chapter.price_kobo || 0);
      }

      if (amount <= 0) {
        return respond({ error: "This content is free." }, 400);
      }

      const { data: existing } = await admin
        .from("book_purchases")
        .select("id")
        .eq("user_id", user.id)
        .eq("book_id", book_id)
        .eq("status", "success")
        .eq("purchase_type", "book")
        .limit(1);

      if (existing && existing.length > 0) {
        return respond({ error: "You already own this book." }, 409);
      }

      if (chapter_id) {
        const { data: owned } = await admin
          .from("book_purchases")
          .select("id")
          .eq("user_id", user.id)
          .eq("book_id", book_id)
          .eq("chapter_id", chapter_id)
          .eq("purchase_type", "chapter")
          .eq("status", "success")
          .limit(1);

        if (owned && owned.length > 0) {
          return respond({ error: "You already own this chapter." }, 409);
        }
      }

      const { data: purchase, error: insertError } = await admin
        .from("book_purchases")
        .insert({
          user_id: user.id,
          book_id,
          chapter_id: chapter_id || null,
          purchase_type: purchaseType,
          amount,
          currency: "NGN",
          status: "pending",
        })
        .select("id")
        .single();

      if (insertError) {
        return respond({ error: insertError.message }, 500);
      }

      const callbackUrl =
        "https://salimonakeem165-byte.github.io/Afrisage-/read.html";

      const payment = await fetch(
        "https://api.paystack.co/transaction/initialize",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            email: user.email,
            amount,
            currency: "NGN",
            callback_url: callbackUrl,
            metadata: {
              purchase_id: purchase.id,
              user_id: user.id,
              book_id,
              chapter_id: chapter_id || null,
              purchase_type: purchaseType,
            },
          }),
        },
      );

      const result = await payment.json();

      if (!payment.ok || !result.status) {
        await admin
          .from("book_purchases")
          .delete()
          .eq("id", purchase.id);

        return respond({
          error: result.message || "Could not initialize payment.",
        }, 400);
      }

      await admin
        .from("book_purchases")
        .update({ payment_reference: result.data.reference })
        .eq("id", purchase.id);

      return respond({
        authorization_url: result.data.authorization_url,
        reference: result.data.reference,
      });
    }

    if (action === "verify") {
      if (!reference) {
        return respond({ error: "Payment reference is required." }, 400);
      }

      const verification = await fetch(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        {
          headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` },
        },
      );

      const result = await verification.json();

      if (!verification.ok || !result.status ||
          result.data.status !== "success") {
        return respond({ error: "Payment has not been confirmed." }, 400);
      }

      const metadata = result.data.metadata || {};

      const { data: purchase, error: purchaseError } = await admin
        .from("book_purchases")
        .select("*")
        .eq("payment_reference", reference)
        .eq("user_id", user.id)
        .single();

      if (purchaseError || !purchase) {
        return respond({ error: "Purchase record not found." }, 404);
      }

      if (
        metadata.user_id !== user.id ||
        metadata.purchase_id !== purchase.id ||
        Number(result.data.amount) !== Number(purchase.amount)
      ) {
        return respond({ error: "Payment details do not match." }, 403);
      }

      const { error: updateError } = await admin
        .from("book_purchases")
        .update({ status: "success" })
        .eq("id", purchase.id);

      if (updateError) {
        return respond({ error: updateError.message }, 500);
      }

      return respond({
        success: true,
        message: "Payment confirmed. Your content is now unlocked.",
      });
    }

    return respond({ error: "Invalid action." }, 400);
  } catch (error) {
    return respond({
      error: error instanceof Error ? error.message : "Unexpected error.",
    }, 500);
  }
});
