const apicache = require('apicache');
const apiService = require('./services/api');

const cache = apicache.middleware;

module.exports = (app) => {
  // GET methods
  app.get('/listrecordsdb', cache('5 minutes'), (req, res) => {
    apiService.getAllRecordsDBAPI(req, res);
  });
  app.get('/listrecords', cache('5 minutes'), (req, res) => {
    apiService.listDNSRecordsAPI(req, res);
  });
  // Before the generic route below, which answers every id with a fixed token.
  app.get('/.well-known/pki-validation/fdm-probe', (req, res) => {
    apiService.fdmProbe(req, res);
  });
  app.get('/.well-known/pki-validation/:id?', cache('5 minutes'), (req, res) => {
    apiService.pkiValidation(req, res);
  });
  app.get('/appips/:appname?', cache('20 seconds'), (req, res) => {
    apiService.getAppIpsAPI(req, res);
  });
};
