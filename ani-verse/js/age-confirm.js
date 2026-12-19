document.getElementById("confirm-age").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await fetch("/api/age/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AniFlick-Request": "1" },
      credentials: "same-origin",
      body: JSON.stringify({ confirmed: true }),
    });
    if (result.ok) return location.reload();
  } catch {}
  document.getElementById("age-status").textContent = "Confirmation could not be saved. Please try again.";
  button.disabled = false;
});
