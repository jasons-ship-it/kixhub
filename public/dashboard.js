(async function loadDashboard() {
  const list = document.getElementById("moduleList");

  try {
    const res = await fetch("/api/modules");
    if (!res.ok) throw new Error("Failed to load modules");

    const modules = await res.json();

    list.innerHTML = "";

    if (!modules.length) {
      list.innerHTML = "<li>No modules enabled</li>";
      return;
    }

    modules.forEach(mod => {
      const li = document.createElement("li");
      const link = document.createElement("a");

      link.href = mod.route;
      link.textContent = mod.name;

      li.appendChild(link);
      list.appendChild(li);
    });

  } catch (err) {
    console.error(err);
    list.innerHTML = "<li>Error loading modules</li>";
  }
})();