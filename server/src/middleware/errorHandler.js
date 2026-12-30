function errorHandler(err, req, res, next) {
  console.error('伺服器錯誤:', err);

  if (err.message && err.message.includes('Multer')) {
    return res.status(400).json({ error: `檔案上傳錯誤: ${err.message}` });
  }

  res.status(err.status || 500).json({
    error: err.message || '內部伺服器錯誤',
  });
}

module.exports = errorHandler;
