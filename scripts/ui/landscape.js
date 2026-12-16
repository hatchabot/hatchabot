  const L = {
    phoneLandscapeConsoleInsets: async () => {
      seenReply('a1');
      const root = document.documentElement, names = ['--safe-top', '--safe-bottom', '--safe-left', '--safe-right'];
      const before = names.map(name => root.style.getPropertyValue(name));
      try {
        root.style.setProperty('--safe-top', '0px'); root.style.setProperty('--safe-bottom', '21px');
        root.style.setProperty('--safe-left', '59px'); root.style.setProperty('--safe-right', '59px');
        const a = v2Find('a1'); await openGateway(a.id, a.slug);
        const box = consoleDlg.getBoundingClientRect();
        ok('landscape console avoids the notch on both sides', box.left >= 59 && box.right <= innerWidth - 59);
        ok('landscape console avoids the home indicator', box.bottom <= innerHeight - 21);
        for (const el of consoleDlg.querySelectorAll('.console-bar button')) {
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) continue;
          ok('landscape header control stays inside safe bounds', r.left >= 59 && r.right <= innerWidth - 59 && r.top >= 0);
        }
      } finally {
        if (consoleDlg.open) closeConsole();
        names.forEach((name, i) => before[i] ? root.style.setProperty(name, before[i]) : root.style.removeProperty(name));
      }
    },
  };
