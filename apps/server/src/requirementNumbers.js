const shanghai = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', year: '2-digit', month: '2-digit',
});

export function numberMonth(date = new Date()) {
  return shanghai.format(date).split('/').reverse().join('');
}

export function allocatedNumbers(prds) {
  return prds.filter(prd => prd.allocation).map(({ id, allocation }) => {
    const [, month, digits] = allocation.code.split('-');
    const serial = Number(digits);
    if (requirementCode(month, serial) !== allocation.code) throw new RangeError('需求编号无效。');
    return { prdId: id, month, serial };
  });
}

export function numberFloor(prds, month) {
  return allocatedNumbers(prds).reduce((max, entry) =>
    entry.month === month ? Math.max(max, entry.serial) : max, 0);
}

export function requirementCode(month, serial) {
  if (!/^\d{2}(0[1-9]|1[0-2])$/.test(month) || !Number.isSafeInteger(serial) || serial < 1) {
    throw new RangeError('需求编号的月份或序号无效。');
  }
  return 'R-' + month + '-' + String(serial).padStart(3, '0');
}
