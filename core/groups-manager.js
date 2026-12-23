// Groups: several switches shown to home apps as one (e.g. two yard floodlights → "Yard Lights").
// Stored in groups.json (gitignored). Changes reach the home apps after a restart, like scenes.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const validate = require('./validate');

const FILE = path.join(__dirname, '..', 'groups.json');

class GroupsManager {
  getAll() {
    try {
      return JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch {
      return [];
    }
  }

  save(groups) {
    fs.writeFileSync(FILE, JSON.stringify(groups, null, 2));
  }

  create(data) {
    const groups = this.getAll();
    const group = { ...validate.group(data), id: crypto.randomUUID() };
    groups.push(group);
    this.save(groups);
    return group;
  }

  update(id, data) {
    const groups = this.getAll();
    const i = groups.findIndex(g => g.id === id);
    if (i === -1) throw new Error('Group not found');
    groups[i] = { ...groups[i], ...validate.group(data, true), id };
    this.save(groups);
    return groups[i];
  }

  delete(id) {
    this.save(this.getAll().filter(g => g.id !== id));
  }

  // Devices whose own switch is kept out of the home apps because a group stands in for them
  hiddenDeviceIds(groups = this.getAll()) {
    return new Set(groups.filter(g => g.hideMembers !== false).flatMap(g => g.members));
  }
}

module.exports = new GroupsManager();
