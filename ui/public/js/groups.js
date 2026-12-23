(function () {
  var devices = window.DEVICES_DATA || [];
  var groups = window.GROUPS || [];
  var modal = document.getElementById('group-modal');
  if (!modal) return;

  // Anything with an on/off switch can join a group
  function switchable(d) {
    if (d.plugin === 'daikin') return false;
    if (d.plugin === 'mqtt') return String(d.capabilities || '').split(',').map(function (c) { return c.trim(); }).indexOf('power') !== -1;
    return true;
  }

  function renderMembers(selected) {
    var list = document.getElementById('group-members');
    list.innerHTML = '';
    devices.filter(switchable).forEach(function (d) {
      var row = document.createElement('label');
      row.className = 'row';
      row.style.cursor = 'pointer';
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.value = d.id;
      box.checked = selected.indexOf(d.id) !== -1;
      box.style.cssText = 'width:20px;height:20px;accent-color:var(--accent)';
      var main = document.createElement('span');
      main.className = 'row-main';
      var title = document.createElement('span');
      title.className = 'row-title';
      title.textContent = d.name;
      main.appendChild(title);
      if (d.room || d.enabled === false) {
        var sub = document.createElement('span');
        sub.className = 'row-sub';
        sub.textContent = [d.room, d.enabled === false ? 'disabled' : ''].filter(Boolean).join(' · ');
        main.appendChild(sub);
      }
      row.appendChild(box);
      row.appendChild(main);
      list.appendChild(row);
    });
  }

  function open(group) {
    group = group || {};
    document.getElementById('group-modal-title').textContent = group.id ? 'Edit group' : 'New group';
    document.getElementById('group-id').value = group.id || '';
    document.getElementById('group-name').value = group.name || '';
    document.getElementById('group-room').value = group.room || '';
    document.getElementById('group-hide').checked = group.hideMembers !== false;
    renderMembers(group.members || []);
    modal.classList.add('is-open');
  }

  // Home apps pick up new or changed groups when the bridge restarts
  function offerRestart(message) {
    if (!confirm(message + '\n\nRestart Rowan Hub now so your home apps see the change?')) return location.reload();
    fetch('/api/system/restart', { method: 'POST' }).catch(function () {});
    showToast('Restarting…', 'success');
    var tries = 0;
    setTimeout(function poll() {
      fetch('/api/system').then(function (r) { if (r.ok) location.reload(); else throw 0; })
        .catch(function () { if (++tries < 60) setTimeout(poll, 2000); else location.reload(); });
    }, 4000);
  }

  var addBtn = document.getElementById('btn-add-group');
  if (addBtn) addBtn.addEventListener('click', function () { open(); });

  document.querySelectorAll('.btn-edit-group').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var id = this.dataset.id;
      open(groups.find(function (g) { return g.id === id; }));
    });
  });

  document.getElementById('btn-save-group').addEventListener('click', function () {
    var id = document.getElementById('group-id').value;
    var body = {
      name: document.getElementById('group-name').value.trim(),
      room: document.getElementById('group-room').value.trim(),
      hideMembers: document.getElementById('group-hide').checked,
      members: [].map.call(document.querySelectorAll('#group-members input:checked'), function (b) { return b.value; }),
    };
    if (!body.name) { alert('Name is required'); return; }
    if (body.members.length < 2) { alert('Pick at least two devices'); return; }
    fetch(id ? '/api/groups/' + id : '/api/groups', {
      method: id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'Request failed'); }); })
      .then(function () { modal.classList.remove('is-open'); offerRestart('Group saved.'); })
      .catch(function (e) { alert('Save failed: ' + e.message); });
  });

  document.querySelectorAll('.btn-delete-group').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (!confirm('Delete the group “' + this.dataset.name + '”? Its devices go back to showing on their own in your home apps.')) return;
      fetch('/api/groups/' + this.dataset.id, { method: 'DELETE' })
        .then(function () { offerRestart('Group deleted.'); });
    });
  });
})();
