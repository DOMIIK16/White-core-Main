const form = document.getElementById("reset-form");
const waiting = document.getElementById("reset-waiting");
const links = document.getElementById("reset-links");
const errorBox = document.getElementById("reset-error");
const successBox = document.getElementById("reset-success");

function showError(message) {
  waiting.hidden = true;
  form.hidden = true;
  errorBox.textContent = message;
  errorBox.hidden = false;
  links.hidden = false;
}

const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
const accessToken = params.get("access_token");
const type = params.get("type");

if (!accessToken || (type && type !== "recovery")) {
  showError(
    "This reset link is invalid or has expired. Request a new link from the forgot password page.",
  );
} else {
  waiting.hidden = true;
  form.hidden = false;

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.hidden = true;

    const password = document.getElementById("reset-password").value;
    const confirm = document.getElementById("reset-confirm").value;

    if (password.length < 8) {
      errorBox.textContent = "Your new password must be at least 8 characters.";
      errorBox.hidden = false;
      return;
    }
    if (password !== confirm) {
      errorBox.textContent = "The two passwords do not match.";
      errorBox.hidden = false;
      return;
    }

    const button = document.getElementById("reset-submit");
    button.disabled = true;

    try {
      const response = await fetch("/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken, password }),
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.ok) {
        throw new Error(data.error || "We could not update that password.");
      }

      form.hidden = true;
      links.hidden = true;
      successBox.hidden = false;
      window.history.replaceState({}, "", "/reset-password");
      setTimeout(() => {
        window.location.href = "/login";
      }, 2200);
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
      button.disabled = false;
    }
  });
}
